// Connects this process to the browser extension(s), sharing the extension connections between every
// local MCP process on the machine.
//
// The first process to bind 127.0.0.1:<port> becomes the "hub": the extensions connect to it and it runs
// calls through per-profile relays. Any other process finds the port taken and connects to the hub as a
// "peer" (path /peer), which forwards its calls over that socket. If the hub exits, a peer takes over.
//
// Several Chrome profiles can be connected at once, each under its own label (?label= on the socket URL).
// Only the hub decides which profile a call goes to (see routing.ts); a peer forwards the target it was
// configured with and holds no profile state.

import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { CLOSE_LABEL_IN_USE, CLOSE_REPLACED, HUB_BANNER, PING, PROTOCOL, type HubToExtension } from '../../shared/protocol';
import { DEFAULT_LABEL, normalizeLabel, parseInstance, parseLabelStrict } from '../../shared/profile-label';
import {
  type CallResult,
  type CallRequest,
  DEFAULT_GRACE_MS,
  encodeCall,
  encodeCancel,
  errorResult,
  parseExtensionMessage,
  Relay,
  type RelayLink,
} from '../../shared/relay';
import { legacyPeerText, notConnectedText, route } from './routing';

/** A link calls go out on: the extension itself (hub) or the hub process (peer). */
interface Wire extends RelayLink {
  peer: boolean;
}

/** Peer -> hub: run this call and answer with a `result` message carrying the same id. */
interface PeerCall extends CallRequest {
  type: 'relay';
  id: string;
  /** 2 from a peer that knows about profiles; older peers send nothing. */
  v?: number;
}

/** The hub answers a peer this long before the peer's own timer, so the hub's error text wins. */
const PEER_SLACK_MS = 3000;
const RETRY_MS = 1000;
/** More simultaneous profiles than this is certainly a mistake (or abuse). */
const MAX_PROFILES = 8;
/** How often a profile's relay that still has calls in flight is checked for idleness after its Chrome left. */
const GC_MS = 25_000;

const NOT_CONNECTED =
  'Chrome is not connected to the local server. Ask the user to open Chrome, click the Helmsman icon and turn on "Local mode".';

export interface Bridge {
  call(tool: string, args: Record<string, unknown>, timeoutMs: number, safeToRepeat: boolean, agent: string, profile?: string): Promise<CallResult>;
  close(): void;
}

export interface BridgeOptions {
  port: number;
  /** Only this extension id may connect (default: any chrome-extension:// origin). */
  extensionId?: string;
  /** The Chrome profile label this MCP entry is bound to (HELMSMAN_TARGET); unset means "the only connected profile". */
  target?: string;
  log: (line: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One connected Chrome profile on the hub. */
interface Profile {
  label: string;
  relay: Relay<Wire>;
  wire?: Wire;
  ws?: WebSocket;
  instance?: string;
}

/** Per-caller routing memory: the hub's own MCP process, and each peer connection, pin their first profile. */
interface Caller {
  pinned?: string;
}

export function startBridge({ port, extensionId, target, log }: BridgeOptions): Bridge {
  let hub: http.Server | undefined;
  let peerSocket: WebSocket | undefined;
  let closed = false;
  let role: 'hub' | 'peer' | undefined;

  // ---- hub role: one relay per connected profile --------------------------------

  const profiles = new Map<string, Profile>();
  const connectedLabels = () => [...profiles.values()].filter((p) => p.wire).map((p) => p.label);

  function profileFor(label: string): Profile {
    let p = profiles.get(label);
    if (!p) {
      const created: Profile = {
        label,
        relay: new Relay<Wire>({
          current: () => created.wire,
          notConnected: NOT_CONNECTED,
          encode: (id, req) => encodeCall(id, req),
          encodeCancel: (id) => encodeCancel(id),
        }),
      };
      profiles.set(label, created);
      p = created;
    }
    return p;
  }

  /** Drops a profile's relay once its Chrome is gone and no call is waiting on it. */
  function collect(p: Profile) {
    if (p.wire || profiles.get(p.label) !== p) return;
    if (p.relay.isIdle()) profiles.delete(p.label);
    else setTimeout(() => collect(p), GC_MS).unref?.();
  }

  const anyWaiters: Array<() => void> = [];
  const waitForAnyProfile = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const i = anyWaiters.indexOf(done);
        if (i >= 0) anyWaiters.splice(i, 1);
        resolve();
      }, ms);
      anyWaiters.push(done);
    });

  /** Decides the profile and runs the call on it. Never rejects. */
  async function hubCall(caller: Caller, req: CallRequest, oldPeer: boolean): Promise<CallResult> {
    const callTarget = req.target;
    if (callTarget !== undefined && parseLabelStrict(callTarget) !== callTarget) {
      return errorResult(`'${callTarget}' is not a valid profile label (lowercase letters, digits and dashes).`);
    }
    let decision = route({ target: callTarget, connected: connectedLabels(), pinned: caller.pinned });
    if (decision.kind === 'wait') {
      await waitForAnyProfile(DEFAULT_GRACE_MS);
      decision = route({ target: callTarget, connected: connectedLabels(), pinned: caller.pinned });
    }
    if (decision.kind === 'wait') return errorResult(NOT_CONNECTED);
    if (decision.kind === 'error') {
      const several = !callTarget && !caller.pinned && connectedLabels().length > 1;
      return errorResult(oldPeer && several ? legacyPeerText(connectedLabels()) : decision.error);
    }
    if (decision.pin) caller.pinned = decision.label;
    const profile = profileFor(decision.label);
    const result = await profile.relay.call(req.tool, req.args, req.timeoutMs, req.safeToRepeat, req.agent);
    collect(profile);
    const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
    if (result.isError && text === NOT_CONNECTED && (decision.label !== DEFAULT_LABEL || connectedLabels().length > 0)) {
      return errorResult(notConnectedText(decision.label, connectedLabels()));
    }
    return result;
  }

  const originAllowed = (origin: string | undefined, path: string): boolean => {
    // Browsers always send Origin; only the extension may connect on `/`, and no web page may reach `/peer`.
    if (path === '/peer') return origin === undefined;
    if (!origin?.startsWith('chrome-extension://')) return false;
    return !extensionId || origin === `chrome-extension://${extensionId}`;
  };

  /** Blocks DNS rebinding: the Host header must name the loopback address we bound. */
  const hostAllowed = (host: string | undefined) => host === `127.0.0.1:${port}` || host === `localhost:${port}`;

  function acceptExtension(ws: WebSocket, label: string, instance: string | undefined) {
    const existing = profiles.get(label);
    // Another install already holds this label and is still connected: refuse the newcomer instead of evicting
    // the profile the user is working with. A reload of the same install (same instance) replaces its own socket.
    if (existing?.ws && existing.ws.readyState === WebSocket.OPEN && instance && existing.instance && instance !== existing.instance) {
      log(`refused a second Chrome profile using the label '${label}'`);
      ws.close(CLOSE_LABEL_IN_USE, 'label in use');
      return;
    }
    if (!existing && profiles.size >= MAX_PROFILES) {
      log(`refused profile '${label}': ${MAX_PROFILES} profiles are already connected`);
      ws.close(CLOSE_LABEL_IN_USE, 'too many profiles');
      return;
    }
    const p = profileFor(label);
    const old = p.wire;
    const oldSocket = p.ws;
    const mine: Wire = { peer: false, send: (d) => ws.send(d) };
    p.wire = mine;
    p.ws = ws;
    p.instance = instance;
    if (old) {
      if (oldSocket && oldSocket !== ws) oldSocket.close(CLOSE_REPLACED, 'Replaced by a newer connection');
      p.relay.lost(old, 'replaced');
    }
    log(`extension connected (profile '${label}')`);
    if (instance) ws.send(JSON.stringify({ type: 'hello' } satisfies HubToExtension)); // only installs that know about labels expect it
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const text = data.toString();
      if (text === PING) return void ws.send('pong');
      const msg = parseExtensionMessage(text);
      if (msg) p.relay.receive(msg);
    });
    ws.on('close', () => {
      p.relay.lost(mine, 'dropped');
      if (p.wire === mine) {
        p.wire = undefined;
        p.ws = undefined;
      }
      log(`extension disconnected (profile '${label}')`);
      collect(p);
    });
    p.relay.connected();
    for (const w of anyWaiters.splice(0)) w();
  }

  function acceptPeer(ws: WebSocket) {
    const caller: Caller = {};
    ws.on('message', async (data) => {
      let msg: PeerCall;
      try {
        msg = JSON.parse(data.toString()) as PeerCall;
      } catch {
        return;
      }
      if (msg?.type !== 'relay' || typeof msg.id !== 'string') return;
      if (msg.target !== undefined && msg.target !== null && typeof msg.target !== 'string') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'result', id: msg.id, content: errorResult('The profile target is not a valid profile label.').content, isError: true }));
        }
        return;
      }
      const req: CallRequest = {
        tool: String(msg.tool),
        args: msg.args && typeof msg.args === 'object' ? msg.args : {},
        agent: typeof msg.agent === 'string' ? msg.agent : undefined,
        timeoutMs: Number(msg.timeoutMs) || 30_000,
        safeToRepeat: msg.safeToRepeat === true,
        target: typeof msg.target === 'string' ? msg.target : undefined,
      };
      const result = await hubCall(caller, req, msg.v !== 2);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'result', id: msg.id, content: result.content, isError: result.isError }));
    });
  }

  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has(PROTOCOL) ? PROTOCOL : false),
  });

  function listen(): Promise<boolean> {
    return new Promise((resolve) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(`${HUB_BANNER}\n`);
      });
      server.on('upgrade', (req, socket: Duplex, head) => {
        const url = new URL(req.url ?? '/', 'http://x');
        const path = url.pathname;
        if (!hostAllowed(req.headers.host) || !originAllowed(req.headers.origin, path)) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        // A missing label is the default profile (older extensions); a malformed one is normalised, never trusted.
        const label = normalizeLabel(url.searchParams.get('label'));
        const instance = parseInstance(url.searchParams.get('instance'));
        wss.handleUpgrade(req, socket, head, (ws) => {
          if (path === '/peer') acceptPeer(ws);
          else acceptExtension(ws, label, instance);
        });
      });
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EADDRINUSE') log(`cannot listen on 127.0.0.1:${port}: ${err.message}`);
        resolve(false);
      });
      server.listen(port, '127.0.0.1', () => {
        server.on('error', (err) => log(`server error: ${err.message}`));
        hub = server;
        resolve(true);
      });
    });
  }

  // ---- peer role -------------------------------------------------------------

  let peerWire: Wire | undefined;
  /** Why this peer refuses to work (the hub on the port is too old for profiles). */
  let peerBlocked: string | undefined;

  const peerRelay = new Relay<Wire>({
    current: () => peerWire,
    notConnected: NOT_CONNECTED,
    // A peer's calls run through the hub's relay, which times out first and cancels them in the browser itself.
    encode: (id, req) =>
      JSON.stringify({
        type: 'relay',
        id,
        v: 2,
        tool: req.tool,
        args: req.args,
        agent: req.agent,
        safeToRepeat: req.safeToRepeat,
        target: req.target,
        timeoutMs: Math.max(1000, req.timeoutMs - PEER_SLACK_MS),
      } satisfies PeerCall),
    encodeCancel: () => undefined,
  });

  /** Does the hub on our port know about profiles? A hub from an older build would ignore HELMSMAN_TARGET. */
  async function hubKnowsProfiles(): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
      return (await res.text()).includes('(labels)');
    } catch {
      return false;
    }
  }

  const roleWaiters: Array<() => void> = [];
  const roleChanged = () => {
    for (const w of roleWaiters.splice(0)) w();
  };

  /** Connects to the hub; resolves when that connection ends (or never came up). */
  function runPeer(): Promise<void> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/peer`, PROTOCOL);
      peerSocket = ws;
      const mine: Wire = { peer: true, send: (d) => ws.send(d) };
      ws.on('open', async () => {
        if (target && !(await hubKnowsProfiles())) {
          peerBlocked =
            `An older Helmsman local server is still running on port ${port}, so HELMSMAN_TARGET='${target}' would be ignored. ` +
            'Ask the user to close the AI clients that started it (or restart them), then try again.';
          log(peerBlocked);
          roleChanged();
          return;
        }
        peerBlocked = undefined;
        peerWire = mine;
        log(`joined the local server on port ${port}`);
        peerRelay.connected();
        roleChanged();
      });
      ws.on('message', (data) => {
        const msg = parseExtensionMessage(data.toString());
        if (msg) peerRelay.receive(msg);
      });
      ws.on('error', () => {});
      ws.on('close', () => {
        if (peerWire === mine) peerWire = undefined;
        peerBlocked = undefined;
        peerRelay.lost(mine, 'dropped');
        resolve();
      });
    });
  }

  void (async () => {
    while (!closed) {
      if (await listen()) {
        role = 'hub';
        roleChanged();
        log(`listening on 127.0.0.1:${port}`);
        return;
      }
      role = 'peer';
      await runPeer();
      await sleep(RETRY_MS);
    }
  })();

  /** Waits until this process is the hub or has a working link to one. */
  async function settled(): Promise<'hub' | 'peer' | undefined> {
    const ready = () => (role === 'hub' ? 'hub' : peerWire || peerBlocked ? 'peer' : undefined);
    if (ready()) return ready();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, DEFAULT_GRACE_MS);
      const done = () => {
        if (ready()) {
          clearTimeout(timer);
          resolve();
        } else roleWaiters.push(done);
      };
      roleWaiters.push(done);
    });
    return ready();
  }

  const self: Caller = {};

  return {
    async call(tool, args, timeoutMs, safeToRepeat, agent, profile) {
      const callTarget = target ?? profile;
      const mode = await settled();
      if (mode === 'hub') return hubCall(self, { tool, args, agent, timeoutMs, safeToRepeat, target: callTarget }, false);
      if (peerBlocked) return errorResult(peerBlocked);
      if (mode === 'peer') return peerRelay.call(tool, args, timeoutMs, safeToRepeat, agent, callTarget);
      return errorResult(NOT_CONNECTED);
    },
    close() {
      closed = true;
      peerSocket?.terminate();
      hub?.close();
      for (const ws of wss.clients) ws.terminate();
    },
  };
}
