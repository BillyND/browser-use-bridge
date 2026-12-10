// browser_network_mock: make matching requests of one tab return a fake response, fail or arrive late.
//
// Safe by construction: at most 10 rules per tab, each expires after 10 minutes, a request is never left
// paused (anything unexpected continues it), and every way a debugger session can end clears the rules.
// Requests served by a service worker, or redirects followed inside the network stack, may bypass the
// Fetch interception that this relies on.

import { markMocked, onEvent, onSessionEnd, pinSession, send } from '../cdp';
import { prepareTab, tabTag } from './tab';
import { tabTool, text, ToolError } from './types';
import { DEFAULT_TTL_MS, MAX_RULES, matchRule, parseAction, globToRegExp, responseHeaders, ruleLine, toBase64, type Action } from './mock-rules';
import type { ToolCtx } from './types';

interface Rule {
  id: string;
  urlPattern: string;
  method?: string;
  action: Action;
  expires: number;
  matcher: RegExp;
}

interface TabMocks {
  rules: Rule[];
  seq: number;
  /** Requests being held back by a delay rule: releasing one lets it through at once. */
  delayed: Map<string, { ruleId: string; release: () => void }>;
  timer?: ReturnType<typeof setTimeout>;
}

const mocks = new Map<number, TabMocks>();
const PIN = 'mock';

async function ttlMs(): Promise<number> {
  // Test hook: a short lifetime for the expiry e2e. Not part of the tool.
  const stored = await chrome.storage.local.get('devMockTtlMs').catch(() => ({}) as Record<string, unknown>);
  const v = Number(stored.devMockTtlMs);
  return Number.isFinite(v) && v >= 200 ? v : DEFAULT_TTL_MS;
}

const continueRequest = (tabId: number, requestId: string) => send(tabId, 'Fetch.continueRequest', { requestId }).catch(() => {});

function releaseDelayed(m: TabMocks, ruleId?: string) {
  for (const [id, d] of [...m.delayed]) {
    if (!ruleId || d.ruleId === ruleId) {
      m.delayed.delete(id);
      d.release();
    }
  }
}

/** Drops rules (all, or the given ids), lets held requests through, and turns interception off with the last rule. */
async function removeRules(tabId: number, ids?: string[]): Promise<void> {
  const m = mocks.get(tabId);
  if (!m) return;
  for (const id of ids ?? m.rules.map((r) => r.id)) releaseDelayed(m, id);
  m.rules = ids ? m.rules.filter((r) => !ids.includes(r.id)) : [];
  if (m.rules.length) return schedule(tabId);
  clearTimeout(m.timer);
  mocks.delete(tabId);
  pinSession(tabId, false, PIN);
  await send(tabId, 'Fetch.disable').catch(() => {});
}

/** Removes expired rules now and arms a timer for the next expiry. */
function schedule(tabId: number) {
  const m = mocks.get(tabId);
  if (!m) return;
  clearTimeout(m.timer);
  const now = Date.now();
  const expired = m.rules.filter((r) => r.expires <= now).map((r) => r.id);
  if (expired.length) {
    void removeRules(tabId, expired);
    return;
  }
  const next = Math.min(...m.rules.map((r) => r.expires));
  m.timer = setTimeout(() => schedule(tabId), Math.max(50, next - now + 20));
}

/** The line every result from a tab with rules carries (outside the untrusted envelope). */
export function mockNote(tabId: number): string | undefined {
  const m = mocks.get(tabId);
  const now = Date.now();
  const live = m?.rules.filter((r) => r.expires > now);
  if (!live?.length) return undefined;
  return `Mocks active on this tab: ${live.map((r) => `${r.id} ${r.method ?? 'ANY'} ${r.urlPattern.slice(0, 60)} -> ${r.action.kind === 'respond' ? r.action.status : r.action.kind === 'fail' ? r.action.reason : `${r.action.delayMs}ms delay`}`).join('; ')}. Responses from these URLs are not the real ones.`;
}

async function onPaused(tabId: number, p: any) {
  const m = mocks.get(tabId);
  const requestId: string = p.requestId;
  try {
    const rule = m && matchRule(m.rules, p.request?.url ?? '', p.request?.method ?? 'GET', Date.now());
    if (!m || !rule) {
      await continueRequest(tabId, requestId);
      // Interception left over from a service worker restart (no rules known): turn it off.
      if (!m) await send(tabId, 'Fetch.disable').catch(() => {});
      return;
    }
    markMocked(tabId, p.networkId, rule.id);
    const a = rule.action;
    if (a.kind === 'respond') {
      await send(tabId, 'Fetch.fulfillRequest', {
        requestId,
        responseCode: a.status,
        responseHeaders: responseHeaders(a, p.request?.headers),
        body: toBase64(a.body ?? ''),
      });
    } else if (a.kind === 'fail') {
      await send(tabId, 'Fetch.failRequest', { requestId, errorReason: a.reason });
    } else {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, a.delayMs);
        m.delayed.set(requestId, { ruleId: rule.id, release: () => (clearTimeout(timer), resolve()) });
      });
      m.delayed.delete(requestId);
      await continueRequest(tabId, requestId);
    }
  } catch {
    // Whatever went wrong, the page must not wait on a paused request.
    await continueRequest(tabId, requestId);
  }
}

let installed = false;
function install() {
  if (installed) return;
  installed = true;
  onEvent((tabId, method, params) => {
    if (method === 'Fetch.requestPaused') void onPaused(tabId, params);
  });
  // The debugger session is gone (Stop, browser_done, tab closed, Chrome dropped it): so are the rules and anything held.
  onSessionEnd((tabId) => {
    const m = mocks.get(tabId);
    if (!m) return;
    clearTimeout(m.timer);
    releaseDelayed(m);
    mocks.delete(tabId);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    const m = mocks.get(tabId);
    if (m) clearTimeout(m.timer);
    mocks.delete(tabId);
  });
}
install();

const listText = (tabId: number) => {
  const m = mocks.get(tabId);
  const now = Date.now();
  return m?.rules.length ? m.rules.map((r) => ruleLine(r.id, r, r.action, now)).join('\n') : 'No mock rules on this tab.';
};

export const mockTools = {
  browser_network_mock: tabTool(async (args, ctx: ToolCtx) => {
    const tab = await prepareTab(ctx, 'Giả lập mạng');
    const tabId = tab.id!;
    const action = String(args.action ?? 'list');
    if (action === 'list') return text(`${tabTag(tabId)}:\n${listText(tabId)}`);
    if (action === 'clear') {
      const n = mocks.get(tabId)?.rules.length ?? 0;
      await removeRules(tabId);
      return text(`${tabTag(tabId)}: removed ${n} mock rule${n === 1 ? '' : 's'}; requests are real again.`);
    }
    if (action === 'remove') {
      const id = String(args.id ?? '');
      const m = mocks.get(tabId);
      if (!m?.rules.some((r) => r.id === id)) throw new ToolError(`No mock rule "${id}" on this tab. Current rules:\n${listText(tabId)}`);
      await removeRules(tabId, [id]);
      return text(`${tabTag(tabId)}: removed ${id}.\n${listText(tabId)}`);
    }
    if (action !== 'add') throw new ToolError('action must be add, list, remove or clear.');

    const urlPattern = String(args.urlPattern ?? '');
    if (!urlPattern || urlPattern.length > 500) throw new ToolError('urlPattern is required (at most 500 characters): a glob over the full URL where * matches anything, e.g. "*/api/cart*".');
    const parsed = parseAction(args);
    if (typeof parsed === 'string') throw new ToolError(parsed);
    const existing = mocks.get(tabId);
    if ((existing?.rules.length ?? 0) >= MAX_RULES) throw new ToolError(`At most ${MAX_RULES} mock rules per tab. Remove one first:\n${listText(tabId)}`);

    const m: TabMocks = existing ?? { rules: [], seq: 0, delayed: new Map() };
    const rule: Rule = {
      id: `m${++m.seq}`,
      urlPattern,
      method: args.method ? String(args.method).toUpperCase() : undefined,
      action: parsed,
      expires: Date.now() + (await ttlMs()),
      matcher: globToRegExp(urlPattern),
    };
    m.rules.push(rule);
    if (!existing) {
      mocks.set(tabId, m);
      pinSession(tabId, true, PIN);
      try {
        await send(tabId, 'Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      } catch (e) {
        await removeRules(tabId);
        throw new ToolError(`Could not start request interception: ${(e as Error).message}`);
      }
    }
    schedule(tabId);
    return text(`${tabTag(tabId)}: added ${rule.id}.\n${listText(tabId)}\nRules last 10 minutes, then disappear; "clear" removes them now. Reload or repeat the request to see the effect.`);
  }),
};
