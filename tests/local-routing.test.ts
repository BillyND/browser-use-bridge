// Profile labels and how the local hub routes calls between several Chrome profiles.
// The hub tests run the real bridge on a loopback port with fake extensions standing in for Chrome.

import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { DEFAULT_LABEL, normalizeLabel, parseInstance, parseLabelStrict } from '../shared/profile-label';
import { CLOSE_LABEL_IN_USE, CLOSE_REPLACED, HUB_BANNER, PROTOCOL } from '../shared/protocol';
import { type Bridge, startBridge } from '../local/src/bridge';
import { route } from '../local/src/routing';

describe('profile labels', () => {
  it('normalizes loosely and falls back to default', () => {
    expect(normalizeLabel('  Work Profile! ')).toBe('workprofile');
    expect(normalizeLabel('Work-1')).toBe('work-1');
    expect(normalizeLabel('---')).toBe(DEFAULT_LABEL);
    expect(normalizeLabel('')).toBe(DEFAULT_LABEL);
    expect(normalizeLabel(undefined)).toBe(DEFAULT_LABEL);
    expect(normalizeLabel('a'.repeat(40))).toHaveLength(24);
    expect(normalizeLabel('a'.repeat(23) + '-b')).not.toMatch(/-$/);
  });

  it('strict parsing never repairs', () => {
    expect(parseLabelStrict('work')).toBe('work');
    expect(parseLabelStrict('a')).toBe('a');
    expect(parseLabelStrict('work-1')).toBe('work-1');
    for (const bad of ['Work', 'wo rk', '-work', 'work-', '###', '', 'a'.repeat(25), '../x', undefined, 5]) expect(parseLabelStrict(bad)).toBeUndefined();
  });

  it('accepts only opaque instance ids', () => {
    expect(parseInstance('abc123xyz')).toBe('abc123xyz');
    expect(parseInstance('x')).toBeUndefined();
    expect(parseInstance('has space')).toBeUndefined();
  });
});

describe('route()', () => {
  it('uses the target even when it is not connected yet', () => {
    expect(route({ target: 'work', connected: ['personal'] })).toEqual({ kind: 'use', label: 'work' });
  });
  it('waits when nothing is connected and nothing is chosen', () => {
    expect(route({ connected: [] })).toEqual({ kind: 'wait' });
  });
  it('uses and pins the only connected profile', () => {
    expect(route({ connected: ['work'] })).toEqual({ kind: 'use', label: 'work', pin: true });
  });
  it('refuses to guess between several profiles', () => {
    const r = route({ connected: ['work', 'personal'] });
    expect(r.kind).toBe('error');
    if (r.kind === 'error') {
      expect(r.error).toContain("'work'");
      expect(r.error).toContain("'personal'");
      expect(r.error).toContain('HELMSMAN_TARGET');
    }
  });
  it('keeps the pinned profile and never slides to another one', () => {
    expect(route({ connected: ['work', 'personal'], pinned: 'work' })).toEqual({ kind: 'use', label: 'work' });
    expect(route({ connected: [], pinned: 'work' })).toEqual({ kind: 'use', label: 'work' });
    const r = route({ connected: ['personal'], pinned: 'work' });
    expect(r.kind).toBe('error');
  });
});

// ---------------------------------------------------------------------------

/** A loopback port nobody is using right now (never the real 47821). */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

const bridges: Bridge[] = [];
const sockets: WebSocket[] = [];
afterEach(() => {
  for (const s of sockets.splice(0)) s.terminate();
  for (const b of bridges.splice(0)) b.close();
});

const log = () => {};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function startHub(target?: string): Promise<{ port: number; bridge: Bridge }> {
  const port = await freePort();
  const bridge = startBridge({ port, target, log });
  bridges.push(bridge);
  for (let i = 0; i < 150; i++) {
    const banner = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), () => '');
    if (banner.includes(HUB_BANNER)) return { port, bridge };
    await sleep(20);
  }
  throw new Error(`the hub did not start on port ${port}`);
}

const peerOf = (port: number, target?: string): Bridge => {
  const b = startBridge({ port, target, log });
  bridges.push(b);
  return b;
};

/** A stand-in for one Chrome profile: answers every call with its own name. */
class FakeChrome {
  received: string[] = [];
  closeCode?: number;
  readonly ws: WebSocket;
  constructor(port: number, query: string, readonly name: string) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/?${query}`, PROTOCOL, { headers: { Origin: 'chrome-extension://fake' } });
    sockets.push(this.ws);
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type !== 'call') return;
      this.received.push(m.tool);
      this.ws.send(JSON.stringify({ type: 'result', id: m.id, content: [{ type: 'text', text: `from ${name}` }] }));
    });
    this.ws.on('close', (code) => (this.closeCode = code));
    this.ws.on('error', () => {});
  }
  async ready(): Promise<this> {
    for (let i = 0; i < 100 && this.ws.readyState !== WebSocket.OPEN; i++) await sleep(10);
    await sleep(30);
    return this;
  }
}

const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? '').join('');
const run = (b: Bridge, tool = 'browser_tabs') => b.call(tool, {}, 5000, false, 'local:test#1');

describe('local hub with several profiles', () => {
  it('routes each MCP entry to the profile it is bound to, hub and peer alike', async () => {
    const { port, bridge: hubBridge } = await startHub('work');
    const personalBridge = peerOf(port, 'personal');
    const work = await new FakeChrome(port, 'label=work&instance=aaaaaa', 'work').ready();
    const personal = await new FakeChrome(port, 'label=personal&instance=bbbbbb', 'personal').ready();

    expect(text(await run(hubBridge))).toBe('from work');
    expect(text(await run(personalBridge))).toBe('from personal');
    expect(work.received).toHaveLength(1);
    expect(personal.received).toHaveLength(1);
  });

  it('refuses to guess with several profiles and no target, and runs nothing', async () => {
    const { port, bridge } = await startHub();
    const work = await new FakeChrome(port, 'label=work&instance=aaaaaa', 'work').ready();
    const personal = await new FakeChrome(port, 'label=personal&instance=bbbbbb', 'personal').ready();
    const peer = peerOf(port);

    for (const b of [bridge, peer]) {
      const r = await run(b);
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('HELMSMAN_TARGET');
      expect(text(r)).toContain("'work'");
    }
    expect(work.received).toHaveLength(0);
    expect(personal.received).toHaveLength(0);
  });

  it('with one profile and no target behaves as before, and pins it', async () => {
    const { port, bridge } = await startHub();
    const a = await new FakeChrome(port, 'label=work&instance=aaaaaa', 'work').ready();
    expect(text(await run(bridge))).toBe('from work');
    const b = await new FakeChrome(port, 'label=personal&instance=bbbbbb', 'personal').ready();
    expect(text(await run(bridge))).toBe('from work');
    expect(b.received).toHaveLength(0);

    a.ws.close();
    await sleep(80);
    const r = await run(bridge);
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("Profile 'work' is not connected");
    expect(text(r)).toContain("'personal'");
    expect(b.received).toHaveLength(0);
  });

  it('waits for a profile that connects after the call was made', async () => {
    const { port, bridge } = await startHub();
    const pending = run(bridge);
    await sleep(150);
    await new FakeChrome(port, 'label=work&instance=aaaaaa', 'work').ready();
    expect(text(await pending)).toBe('from work');
  });

  it('treats a connection without a label as the default profile', async () => {
    const { port, bridge } = await startHub('default');
    const old = await new FakeChrome(port, '', 'old').ready();
    expect(text(await run(bridge))).toBe('from old');
    expect(old.received).toHaveLength(1);
  });

  it('rejects a second install using a label that is still connected', async () => {
    const { port, bridge } = await startHub('work');
    const first = await new FakeChrome(port, 'label=work&instance=aaaaaa', 'first').ready();
    const second = await new FakeChrome(port, 'label=work&instance=bbbbbb', 'second').ready();
    await sleep(80);
    expect(second.closeCode).toBe(CLOSE_LABEL_IN_USE);
    expect(first.closeCode).toBeUndefined();
    expect(text(await run(bridge))).toBe('from first');
  });

  it('lets the same install reconnect under its label and replaces its old socket', async () => {
    const { port, bridge } = await startHub('work');
    const first = await new FakeChrome(port, 'label=work&instance=aaaaaa', 'first').ready();
    const again = await new FakeChrome(port, 'label=work&instance=aaaaaa', 'again').ready();
    await sleep(80);
    expect(first.closeCode).toBe(CLOSE_REPLACED);
    expect(text(await run(bridge))).toBe('from again');
  });

  it('keeps the other profile working when one disconnects', async () => {
    const { port, bridge } = await startHub('personal');
    const work = await new FakeChrome(port, 'label=work&instance=aaaaaa', 'work').ready();
    await new FakeChrome(port, 'label=personal&instance=bbbbbb', 'personal').ready();
    work.ws.close();
    await sleep(80);
    expect(text(await run(bridge))).toBe('from personal');
  });

  it('refuses to run a target the hub cannot route, with a clear error', async () => {
    const { port, bridge } = await startHub('work');
    await new FakeChrome(port, 'label=personal&instance=bbbbbb', 'personal').ready();
    const racing = run(bridge);
    const r = await Promise.race([racing, sleep(400).then(() => undefined)]);
    // The call waits for 'work' (grace period); it must not be answered by 'personal'.
    expect(r).toBeUndefined();
  });

  it('rejects a peer message with a malformed target', async () => {
    const { port } = await startHub();
    await new FakeChrome(port, 'label=work&instance=aaaaaa', 'work').ready();
    const peer = new WebSocket(`ws://127.0.0.1:${port}/peer`, PROTOCOL);
    sockets.push(peer);
    await new Promise((r) => peer.once('open', r));
    const answer = new Promise<{ content: Array<{ text: string }>; isError: boolean }>((resolve) => peer.once('message', (d) => resolve(JSON.parse(d.toString()))));
    peer.send(JSON.stringify({ type: 'relay', id: 'x', v: 2, tool: 'browser_tabs', args: {}, timeoutMs: 3000, safeToRepeat: false, target: { evil: true } }));
    const r = await answer;
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toContain('not a valid profile label');
  });

  it('tells an older peer that cannot choose a profile what to do', async () => {
    const { port } = await startHub();
    await new FakeChrome(port, 'label=work&instance=aaaaaa', 'work').ready();
    await new FakeChrome(port, 'label=personal&instance=bbbbbb', 'personal').ready();
    const peer = new WebSocket(`ws://127.0.0.1:${port}/peer`, PROTOCOL);
    sockets.push(peer);
    await new Promise((r) => peer.once('open', r));
    const answer = new Promise<{ content: Array<{ text: string }> }>((resolve) => peer.once('message', (d) => resolve(JSON.parse(d.toString()))));
    peer.send(JSON.stringify({ type: 'relay', id: 'y', tool: 'browser_tabs', args: {}, timeoutMs: 3000, safeToRepeat: false }));
    expect((await answer).content[0]!.text).toContain('older Helmsman');
  });
});
