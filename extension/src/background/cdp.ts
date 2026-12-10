// chrome.debugger (Chrome DevTools Protocol) per tab: attach on demand, keep
// buffers of console messages, network requests and the open JS dialog, and
// detach after a quiet period so the "debugging" bar goes away.

import { describeInitiator, framesOf, POST_DATA_LIMIT, pushConsole, withoutStackLines, type ConsoleEntry, type NetworkEntry } from './devtools-format';

const IDLE_DETACH_MS = 3 * 60_000;
const BUFFER_LIMIT = 300;
export const BODY_BUFFER_TOTAL = 10_000_000;
export const BODY_BUFFER_RESOURCE = 2_000_000;

export type { ConsoleEntry, NetworkEntry };
export interface DialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
}

interface TabSession {
  console: ConsoleEntry[];
  /** Last "cN" number handed out in this tab. */
  consoleSeq: number;
  network: Map<string, NetworkEntry>;
  /** Last "rN" number handed out in this tab. */
  netSeq: number;
  /** Real request headers that arrived before their requestWillBeSent. */
  earlyHeaders: Map<string, Record<string, string>>;
  dialog?: DialogInfo;
  idleTimer?: ReturnType<typeof setTimeout>;
  dragData?: unknown;
  /** Request ids still loading, for "network idle" waits. */
  inflight: Set<string>;
  lastNetworkAt: number;
  /** Emulation overrides and request mocks vanish on detach, so a session that carries any stays attached. Each feature pins under its own name. */
  pins: Set<string>;
  /** Mocked requests whose Network.requestWillBeSent had not arrived yet (network id -> rule id). */
  mockedEarly: Map<string, string>;
}

const sessions = new Map<number, TabSession>();
const attaching = new Map<number, Promise<void>>();

export function sessionOf(tabId: number): TabSession | undefined {
  return sessions.get(tabId);
}

function touch(tabId: number) {
  const s = sessions.get(tabId);
  if (!s) return;
  clearTimeout(s.idleTimer);
  if (s.pins.size) return;
  s.idleTimer = setTimeout(() => void detach(tabId), IDLE_DETACH_MS);
}

/** Keeps (or stops keeping) the debugger attached regardless of idleness. `owner` names the feature, so one feature releasing does not unpin another. */
export function pinSession(tabId: number, pinned: boolean, owner = 'emulate') {
  const s = sessions.get(tabId);
  if (!s) return;
  if (pinned) s.pins.add(owner);
  else s.pins.delete(owner);
  touch(tabId);
}

type EndListener = (tabId: number) => void;
const endListeners = new Set<EndListener>();
/** Called whenever a tab's debugger session ends (detach, Stop, browser_done, tab closed, Chrome dropped it): per-tab feature state is gone with it. */
export function onSessionEnd(fn: EndListener): () => void {
  endListeners.add(fn);
  return () => endListeners.delete(fn);
}
const sessionEnded = (tabId: number) => {
  for (const fn of endListeners) {
    try {
      fn(tabId);
    } catch {
      // A failing listener must not block the others.
    }
  }
};

/** Flags a request as answered by a mock rule, in the list shown by browser_network_requests. */
export function markMocked(tabId: number, networkId: string | undefined, ruleId: string) {
  const s = sessions.get(tabId);
  if (!s || !networkId) return;
  const e = s.network.get(networkId);
  if (e) e.mocked = ruleId;
  else s.mockedEarly.set(networkId, ruleId);
}

/** Resolves once the tab has had no request in flight for `quietMs`, or false when `timeoutMs` passes first. */
export async function waitNetworkIdle(tabId: number, quietMs: number, timeoutMs: number, shouldStop: () => void): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    shouldStop();
    const s = sessions.get(tabId);
    if (!s || (s.inflight.size === 0 && Date.now() - s.lastNetworkAt >= quietMs)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

export async function attach(tabId: number): Promise<void> {
  if (sessions.has(tabId)) {
    touch(tabId);
    return;
  }
  let pending = attaching.get(tabId);
  if (!pending) {
    pending = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, '1.3');
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        if (!/already attached/i.test(msg)) {
          throw new Error(
            /Cannot access|chrome:\/\/|extensions gallery|webstore/i.test(msg)
              ? 'Chrome does not allow extensions to control this page (chrome:// pages, the Web Store and other extensions). Open a normal website tab instead.'
              : `Could not take control of the tab: ${msg}`,
          );
        }
      }
      sessions.set(tabId, { pins: new Set(), mockedEarly: new Map(), console: [], consoleSeq: 0, network: new Map(), netSeq: 0, earlyHeaders: new Map(), inflight: new Set(), lastNetworkAt: Date.now() });
      await Promise.all([
        send(tabId, 'Page.enable'),
        send(tabId, 'Runtime.enable'),
        // Bodies stay readable through browser_network_requests {id, include:["body"]}; Chrome keeps them up to these caps (per tab).
        send(tabId, 'Network.enable', { maxTotalBufferSize: BODY_BUFFER_TOTAL, maxResourceBufferSize: BODY_BUFFER_RESOURCE }).catch(() => {}),
        // Background tabs behave as focused, so input, rendering and screenshots work without bringing them to the front.
        send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {}),
      ]);
      touch(tabId);
    })().finally(() => attaching.delete(tabId));
    attaching.set(tabId, pending);
  }
  return pending;
}

export async function detach(tabId: number): Promise<void> {
  const s = sessions.get(tabId);
  if (s) clearTimeout(s.idleTimer);
  sessions.delete(tabId);
  sessionEnded(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
}

export async function detachAll(): Promise<void> {
  await Promise.all([...sessions.keys()].map((id) => detach(id)));
}

export async function send<T = any>(tabId: number, method: string, params?: object): Promise<T> {
  touch(tabId);
  try {
    return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (/not attached|Detached/i.test(msg)) {
      sessions.delete(tabId);
      sessionEnded(tabId);
      await attach(tabId);
      return (await chrome.debugger.sendCommand({ tabId }, method, params)) as T;
    }
    throw new Error(`${method}: ${msg}`);
  }
}

type Listener = (tabId: number, method: string, params: any) => void;
const extraListeners = new Set<Listener>();
export function onEvent(fn: Listener): () => void {
  extraListeners.add(fn);
  return () => extraListeners.delete(fn);
}

export function installCdpListeners() {
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId !== undefined) {
      const s = sessions.get(source.tabId);
      if (s) clearTimeout(s.idleTimer);
      sessions.delete(source.tabId);
      sessionEnded(source.tabId);
    }
  });

  chrome.debugger.onEvent.addListener((source, method, params: any) => {
    const tabId = source.tabId;
    if (tabId === undefined) return;
    for (const fn of extraListeners) fn(tabId, method, params);
    const s = sessions.get(tabId);
    if (!s) return;
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const text = (params.args ?? [])
          .map((a: any) => (a.value !== undefined ? String(a.value) : (a.description ?? a.type)))
          .join(' ');
        const { frames, more } = framesOf(params.stackTrace);
        pushConsole(s.console, { level: params.type, text: text.slice(0, 2000), t: Date.now(), stack: frames, moreFrames: more || undefined }, () => ++s.consoleSeq);
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = params.exceptionDetails ?? {};
        let { frames, more } = framesOf(d.stackTrace);
        // An uncaught error without a stack still says where it was thrown.
        if (!frames.length && d.url) frames = [{ fn: '(anonymous)', url: d.url, line: Number(d.lineNumber ?? 0) + 1, col: Number(d.columnNumber ?? 0) + 1 }];
        pushConsole(
          s.console,
          { level: 'error', text: (frames.length ? withoutStackLines(d.exception?.description ?? d.text ?? 'Uncaught error') : (d.exception?.description ?? d.text ?? 'Uncaught error')).slice(0, 2000), url: d.url, t: Date.now(), stack: frames, moreFrames: more || undefined },
          () => ++s.consoleSeq,
        );
        break;
      }
      case 'Network.requestWillBeSent': {
        if (params.type !== 'EventSource' && params.type !== 'Ping') s.inflight.add(params.requestId);
        s.lastNetworkAt = Date.now();
        const prev = s.network.get(params.requestId);
        if (prev && params.redirectResponse) {
          // The earlier hop of a redirect chain stays in the list as its own entry (no body).
          s.network.delete(params.requestId);
          prev.id = `${params.requestId}:r${prev.seq}`;
          prev.status = params.redirectResponse.status;
          prev.responseHeaders = params.redirectResponse.headers;
          prev.redirect = true;
          prev.endTs = params.timestamp * 1000;
          s.network.set(prev.id, prev);
        }
        const early = s.earlyHeaders.get(params.requestId);
        s.earlyHeaders.delete(params.requestId);
        const mockedEarly = s.mockedEarly.get(params.requestId);
        s.mockedEarly.delete(params.requestId);
        s.network.set(params.requestId, {
          id: params.requestId,
          seq: ++s.netSeq,
          method: params.request.method,
          url: params.request.url,
          type: params.type,
          t: Date.now(),
          startTs: params.timestamp * 1000,
          requestHeaders: early ?? params.request.headers,
          postData: params.request.postData?.slice(0, POST_DATA_LIMIT),
          hasPostData: params.request.hasPostData,
          initiator: describeInitiator(params.initiator),
          mocked: mockedEarly,
        });
        break;
      }
      case 'Network.requestWillBeSentExtraInfo': {
        // The extra info carries the headers Chrome really sent (cookies included).
        const e = s.network.get(params.requestId);
        if (e) e.requestHeaders = params.headers;
        else {
          s.earlyHeaders.set(params.requestId, params.headers);
          if (s.earlyHeaders.size > 100) s.earlyHeaders.delete(s.earlyHeaders.keys().next().value!);
        }
        break;
      }
      case 'Network.responseReceived': {
        const e = s.network.get(params.requestId);
        if (e) {
          e.status = params.response.status;
          e.mimeType = params.response.mimeType;
          e.timing = params.response.timing;
          e.responseHeaders ??= params.response.headers;
        }
        // Once headers are in, the request counts as settled for idle detection (bodies may stream on).
        s.inflight.delete(params.requestId);
        s.lastNetworkAt = Date.now();
        break;
      }
      case 'Network.responseReceivedExtraInfo': {
        const e = s.network.get(params.requestId);
        if (e) e.responseHeaders = params.headers;
        break;
      }
      case 'Network.loadingFailed': {
        const e = s.network.get(params.requestId);
        if (e) {
          e.failed = params.errorText;
          e.endTs = params.timestamp * 1000;
        }
        s.inflight.delete(params.requestId);
        s.lastNetworkAt = Date.now();
        break;
      }
      case 'Network.loadingFinished': {
        const e = s.network.get(params.requestId);
        if (e) {
          e.endTs = params.timestamp * 1000;
          e.encodedBytes = params.encodedDataLength;
        }
        s.inflight.delete(params.requestId);
        s.lastNetworkAt = Date.now();
        break;
      }
      case 'Page.frameNavigated':
        if (!params.frame?.parentId) s.inflight.clear();
        break;
      case 'Page.javascriptDialogOpening':
        s.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt };
        break;
      case 'Page.javascriptDialogClosed':
        s.dialog = undefined;
        break;
      case 'Input.dragIntercepted':
        s.dragData = params.data;
        break;
    }
    if (s.console.length > BUFFER_LIMIT) s.console.splice(0, s.console.length - BUFFER_LIMIT);
    if (s.network.size > BUFFER_LIMIT) {
      const first = s.network.keys().next().value;
      if (first !== undefined) s.network.delete(first);
    }
  });
}
