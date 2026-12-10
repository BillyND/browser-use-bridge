import { afterEach, describe, expect, it, vi } from 'vitest';
import { globToRegExp, matchRule, MAX_BODY_BYTES, parseAction, responseHeaders, ruleLine, toBase64 } from '../extension/src/background/tools/mock-rules';

describe('mock rule helpers', () => {
  it('matches globs against the full URL with literal special characters', () => {
    const m = (pattern: string, url: string) => globToRegExp(pattern).test(url);
    expect(m('*/api/cart*', 'http://localhost:4100/api/cart?x=1')).toBe(true);
    expect(m('*/api/cart', 'http://localhost:4100/api/cart?x=1')).toBe(false);
    expect(m('http://a.test/x?y=1', 'http://a.test/x?y=1')).toBe(true);
    expect(m('http://a.test/x?y=1', 'http://a.test/xzy=1')).toBe(false);
    expect(m('http://a.test/a.b', 'http://a.test/aXb')).toBe(false);
    expect(m('*', 'anything at all')).toBe(true);
    expect(m('http://a.test/(x)+[y]', 'http://a.test/(x)+[y]')).toBe(true);
  });

  it('requires exactly one of respond, fail or delayMs', () => {
    expect(parseAction({})).toContain('exactly one');
    expect(parseAction({ respond: {}, fail: 'failed' })).toContain('exactly one');
    expect(parseAction({ respond: { status: 500 } })).toMatchObject({ kind: 'respond', status: 500 });
  });

  it('validates respond: status, headers, body size, JSON stringify, content type', () => {
    expect(parseAction({ respond: {} })).toMatchObject({ kind: 'respond', status: 200, body: '', contentType: 'text/plain; charset=utf-8' });
    expect(typeof parseAction({ respond: { status: 99 } })).toBe('string');
    expect(typeof parseAction({ respond: { status: 'x' } })).toBe('string');
    expect(typeof parseAction({ respond: { headers: { 'bad name': 'v' } } })).toBe('string');
    expect(typeof parseAction({ respond: { headers: { a: 1 } } })).toBe('string');
    expect(parseAction({ respond: { body: { items: [] } } })).toMatchObject({ body: '{"items":[]}', contentType: 'application/json' });
    expect(parseAction({ respond: { body: { a: 1 }, contentType: 'application/vnd.x+json' } })).toMatchObject({ contentType: 'application/vnd.x+json' });
    expect(typeof parseAction({ respond: { body: 'x'.repeat(MAX_BODY_BYTES + 1) } })).toBe('string');
    expect(typeof parseAction({ respond: { body: 'é'.repeat(MAX_BODY_BYTES / 2 + 1) } })).toBe('string');
    expect(typeof parseAction({ respond: 'nope' })).toBe('string');
  });

  it('validates fail reasons and delay bounds', () => {
    expect(parseAction({ fail: 'timedout' })).toEqual({ kind: 'fail', reason: 'TimedOut' });
    expect(parseAction({ fail: 'Connection-Refused' })).toEqual({ kind: 'fail', reason: 'ConnectionRefused' });
    expect(parseAction({ fail: 'nameNotResolved' })).toEqual({ kind: 'fail', reason: 'NameNotResolved' });
    expect(typeof parseAction({ fail: 'explode' })).toBe('string');
    expect(parseAction({ delayMs: 1500 })).toEqual({ kind: 'delay', delayMs: 1500 });
    expect(typeof parseAction({ delayMs: 30001 })).toBe('string');
    expect(typeof parseAction({ delayMs: -1 })).toBe('string');
  });

  it('builds response headers with content-type and a CORS header for cross-origin requests', () => {
    const a = parseAction({ respond: { body: { a: 1 } } });
    if (typeof a === 'string') throw new Error(a);
    const names = (origin?: Record<string, string>) => responseHeaders(a, origin).map((h) => h.name);
    expect(names()).toEqual(['content-type']);
    expect(names({ Origin: 'http://page.test' })).toContain('access-control-allow-origin');
    expect(responseHeaders({ ...a, headers: { 'Access-Control-Allow-Origin': 'x' } }, { origin: 'http://page.test' }).filter((h) => h.name.toLowerCase() === 'access-control-allow-origin')).toHaveLength(1);
  });

  it('picks the first live rule that matches url and method', () => {
    const rule = (urlPattern: string, expires: number, method?: string) => ({ urlPattern, method, expires, matcher: globToRegExp(urlPattern) });
    const rules = [rule('*/a', 100, 'POST'), rule('*/a', 1000), rule('*/b', 1000)];
    expect(matchRule(rules, 'http://x/a', 'GET', 50)).toBe(rules[1]);
    expect(matchRule(rules, 'http://x/a', 'post', 50)).toBe(rules[0]);
    expect(matchRule(rules, 'http://x/a', 'POST', 500)).toBe(rules[1]);
    expect(matchRule(rules, 'http://x/c', 'GET', 50)).toBeUndefined();
    expect(matchRule(rules, 'http://x/b', 'GET', 1000)).toBeUndefined();
  });

  it('encodes unicode bodies and describes rules', () => {
    expect(atob(toBase64('abc'))).toBe('abc');
    expect(new TextDecoder().decode(Uint8Array.from(atob(toBase64('Hà Nội')), (c) => c.charCodeAt(0)))).toBe('Hà Nội');
    expect(ruleLine('m1', { urlPattern: '*/api/cart', method: 'GET', expires: 600_000 }, { kind: 'respond', status: 500 }, 0)).toBe('m1 GET */api/cart -> respond 500 (expires in 10m)');
    expect(ruleLine('m2', { urlPattern: '*', expires: 30_000 }, { kind: 'delay', delayMs: 1500 }, 0)).toBe('m2 ANY * -> delay 1500ms (expires in 30s)');
  });
});

describe('debugger session pins and end hooks', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const loadCdp = async () => {
    const detach = vi.fn(async () => {});
    vi.stubGlobal('chrome', {
      debugger: { attach: vi.fn(async () => {}), detach, sendCommand: vi.fn(async () => ({})), onDetach: { addListener: vi.fn() }, onEvent: { addListener: vi.fn() } },
    });
    const cdp = await import('../extension/src/background/cdp');
    return { cdp, detach };
  };

  it('keeps a tab attached while any feature pins it and detaches after the last unpin', async () => {
    vi.useFakeTimers();
    const { cdp, detach } = await loadCdp();
    await cdp.attach(7);
    cdp.pinSession(7, true, 'emulate');
    cdp.pinSession(7, true, 'mock');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(detach).not.toHaveBeenCalled();
    cdp.pinSession(7, false, 'emulate');
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(detach).not.toHaveBeenCalled();
    cdp.pinSession(7, false, 'mock');
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('tells session-end listeners when a tab is detached', async () => {
    const { cdp } = await loadCdp();
    const ended = vi.fn();
    cdp.onSessionEnd(ended);
    await cdp.attach(9);
    await cdp.detach(9);
    expect(ended).toHaveBeenCalledWith(9);
  });
});
