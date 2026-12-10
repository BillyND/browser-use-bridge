// End-to-end: DevTools-style observability tools (emulation extras, network detail, console,
// css styles, network mock, screencast) against the local fixtures in real Chromium.

import { expect, test } from '@playwright/test';
import { unwrapUntrusted } from './fixtures/helpers';
import { call, SITE_A, startHarness, stopHarness, tabIdOf, type Harness } from './support/harness';

let h: Harness;
const T = 'devtools-agent';
const page = (query = '') => `${SITE_A}/index.html${query}`;

test.beforeAll(async () => {
  h = await startHarness();
});
test.afterAll(async () => {
  await stopHarness(h);
});
test.describe.configure({ mode: 'serial' });

/** Evaluates in a tab and returns the result text after the "result:" line. */
async function evalIn(tabId: number, script: string, agent = T): Promise<string> {
  const r = await call('browser_evaluate', { script, tabId }, agent);
  expect(r.isError, r.text).toBeFalsy();
  return unwrapUntrusted(r.text).split('result:\n')[1];
}
const evalJson = async (tabId: number, script: string) => JSON.parse(JSON.parse(await evalIn(tabId, script)));

let tab: number;
test('open a tab', async () => {
  const r = await call('browser_tabs', { action: 'new', url: page(), name: 'DevTools' }, T);
  expect(r.isError, r.text).toBeFalsy();
  tab = tabIdOf(r.text);
});

test.describe('browser_emulate extras', () => {
  test('geolocation answers the page and clears', async () => {
    let r = await call('browser_emulate', { geolocation: '21.0285,105.8542' }, T);
    expect(r.isError, r.text).toBeFalsy();
    expect(r.text).toContain('geolocation: 21.0285,105.8542');
    const pos = await evalJson(tab, "new Promise((ok, no) => navigator.geolocation.getCurrentPosition(p => ok(JSON.stringify([p.coords.latitude, p.coords.longitude])), e => no(e.message)))");
    expect(pos).toEqual([21.0285, 105.8542]);
    r = await call('browser_emulate', { geolocation: 'nonsense' }, T);
    expect(r.isError).toBe(true);
    r = await call('browser_emulate', { geolocation: 'none' }, T);
    expect(r.text).not.toContain('geolocation:');
    await call('browser_emulate', { reset: true }, T);
  });

  test('media features combine without dropping each other', async () => {
    const probe = "JSON.stringify([matchMedia('(prefers-color-scheme: dark)').matches, matchMedia('(prefers-reduced-motion: reduce)').matches, matchMedia('(forced-colors: active)').matches, matchMedia('(prefers-contrast: more)').matches])";
    await call('browser_emulate', { colorScheme: 'dark' }, T);
    let r = await call('browser_emulate', { reducedMotion: 'reduce', forcedColors: 'active', contrast: 'more' }, T);
    expect(r.isError, r.text).toBeFalsy();
    expect(await evalJson(tab, probe)).toEqual([true, true, true, true]);
    await call('browser_emulate', { reducedMotion: 'none' }, T);
    expect(await evalJson(tab, probe)).toEqual([true, false, true, true]);
    r = await call('browser_emulate', { contrast: 'bogus' }, T);
    expect(r.isError).toBe(true);
    await call('browser_emulate', { reset: true }, T);
    await call('browser_emulate', { colorScheme: 'light' }, T);
    expect(await evalJson(tab, probe)).toEqual([false, false, false, false]);
    await call('browser_emulate', { reset: true }, T);
  });

  test('cpuThrottling is reported and reset', async () => {
    let r = await call('browser_emulate', { cpuThrottling: 4 }, T);
    expect(r.isError, r.text).toBeFalsy();
    expect(r.text).toContain('cpu: 4x slowdown');
    expect((await call('browser_emulate', { cpuThrottling: 0 }, T)).isError).toBe(true);
    r = await call('browser_emulate', { reset: true }, T);
    expect(r.isError, r.text).toBeFalsy();
    expect((await call('browser_emulate', {}, T)).text).toContain('none (normal browsing)');
  });

  test('extraHeaders reach the server, are masked in state and clear on reset', async () => {
    const fetchEcho = "fetch('/api/echo').then(r => r.json()).then(j => JSON.stringify(j.headers))";
    const r = await call('browser_emulate', { extraHeaders: { 'X-Probe': 'token-abc-123' } }, T);
    expect(r.isError, r.text).toBeFalsy();
    expect(r.text).toContain('headers: X-Probe (values hidden)');
    expect(r.text).not.toContain('token-abc-123');
    expect((await evalJson(tab, fetchEcho))['x-probe']).toBe('token-abc-123');
    await call('browser_emulate', { reset: true }, T);
    expect((await evalJson(tab, fetchEcho))['x-probe']).toBeUndefined();
    expect((await call('browser_emulate', { extraHeaders: { 'X-A': 1 } }, T)).isError).toBe(true);
  });

  test('other tabs are untouched', async () => {
    const other = tabIdOf((await call('browser_tabs', { action: 'new', url: page('?other') }, T)).text);
    await call('browser_emulate', { reducedMotion: 'reduce', cpuThrottling: 2, tabId: tab }, T);
    expect(await evalJson(other, "JSON.stringify(matchMedia('(prefers-reduced-motion: reduce)').matches)")).toBe(false);
    expect((await call('browser_emulate', { tabId: other }, T)).text).toContain('none (normal browsing)');
    await call('browser_emulate', { reset: true, tabId: tab }, T);
    await call('browser_tabs', { action: 'close', tabId: other }, T);
  });
});

/** The id ("r12") on the newest list line whose URL contains `part`. */
async function idOf(part: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await call('browser_network_requests', { filter: part, ...extra }, T);
  const lines = unwrapUntrusted(r.text).split('\n').filter((l) => /^r\d+ /.test(l));
  expect(lines.length, r.text).toBeGreaterThan(0);
  return lines[lines.length - 1].split(' ')[0];
}
const detail = async (id: string, extra: Record<string, unknown> = {}) => {
  const r = await call('browser_network_requests', { id, ...extra }, T);
  return { ...r, text: unwrapUntrusted(r.text) };
};

test.describe('network detail', () => {
  test('list lines carry ids and durations; detail shows headers, timing and JSON body', async () => {
    await call('browser_navigate', { url: page(), tabId: tab }, T);
    await evalIn(tab, "fetch('/api/echo?x=1', { method: 'POST', headers: { 'X-Custom': 'hello', Authorization: 'Bearer top-secret-token' }, body: JSON.stringify({ a: 1 }) }).then(r => r.text()).then(() => 'done')");
    await expect.poll(async () => (await call('browser_network_requests', { filter: '/api/echo', tabId: tab }, T)).text).toMatch(/r\d+ POST 200 \w+ \d+ms http:\/\/localhost:\d+\/api\/echo/);
    const id = await idOf('/api/echo');
    let r = await detail(id);
    expect(r.isError, r.text).toBeFalsy();
    expect(r.text).toContain('request headers:');
    expect(r.text).toMatch(/X-Custom: hello/i);
    expect(r.text).toContain('response headers:');
    expect(r.text).toMatch(/x-fixture: yes/i);
    expect(r.text).toContain('timing:');
    expect(r.text).not.toContain('response body:');
    // Sensitive header masked by default, shown on request.
    expect(r.text).toContain('[hidden]');
    expect(r.text).not.toContain('top-secret-token');
    r = await detail(id, { include: ['body'], showSensitiveHeaders: true });
    expect(r.text).toContain('request body:\n{"a":1}');
    expect(r.text).toContain('response body:');
    expect(r.text).toContain('"method":"POST"');
    r = await detail(id, { include: ['headers'], showSensitiveHeaders: true });
    expect(r.text).toContain('top-secret-token');
  });

  test('a failing endpoint shows 500 and its body; filters work', async () => {
    await evalIn(tab, "fetch('/api/fail').then(r => r.status).then(String)");
    await expect.poll(async () => (await call('browser_network_requests', { status: '5xx', tabId: tab }, T)).text).toContain('/api/fail');
    const failed = await call('browser_network_requests', { status: '5xx', tabId: tab }, T);
    expect(unwrapUntrusted(failed.text)).not.toContain('/api/echo');
    const id = await idOf('/api/fail');
    const r = await detail(id, { include: ['body'] });
    expect(r.text).toContain(' 500 ');
    expect(r.text).toContain('"method":"GET"');
    expect((await call('browser_network_requests', { method: 'POST', tabId: tab }, T)).text).toContain('/api/echo');
    expect((await call('browser_network_requests', { method: 'DELETE', tabId: tab }, T)).text).toContain('no captured request matches');
    expect((await call('browser_network_requests', { status: 'weird', tabId: tab }, T)).isError).toBe(true);
    expect((await call('browser_network_requests', { limit: 1, tabId: tab }, T)).text.split('\n').filter((l) => /^r\d+ /.test(l))).toHaveLength(1);
  });

  test('binary bodies report size only and huge text is cut behind a read-more handle', async () => {
    await evalIn(tab, "Promise.all([fetch('/img.gif').then(r => r.blob()), fetch('/api/big').then(r => r.text())]).then(() => 'ok')");
    await expect.poll(async () => (await call('browser_network_requests', { filter: '/api/big', tabId: tab }, T)).text).toMatch(/r\d+ GET 200/);
    let r = await detail(await idOf('/img.gif'), { include: ['body'] });
    expect(r.text).toMatch(/binary, \d+ bytes, image\/gif/);
    r = await detail(await idOf('/api/big'), { include: ['body'] });
    expect(r.text).toContain('line 0 ');
    expect(r.text).toContain('browser_read_more');
    const handle = /"handle":"([^"]+)"/.exec(r.text)![1];
    const more = await call('browser_read_more', { handle, offset: 20000 }, T);
    expect(more.isError, more.text).toBeFalsy();
    expect(more.text).toContain('line ');
  });

  test('unknown ids and ids that are not buffered anymore answer with advice', async () => {
    let r = await detail('r99999');
    expect(r.isError).toBe(true);
    expect(r.text).toContain('No request r99999');
    r = await detail('nonsense');
    expect(r.isError).toBe(true);
    // Overflow the 300-entry buffer: the first request ids fall out.
    await evalIn(tab, "Promise.all(Array.from({ length: 320 }, (_, i) => fetch('/api/echo?n=' + i).then(r => r.text()))).then(() => 'ok')");
    r = await detail('r1');
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Request r1 is no longer buffered (only the last 300 are kept).');
  });

  test('a body still loading or a failed request gives actionable errors', async () => {
    await call('browser_navigate', { url: page('?fail'), tabId: tab }, T);
    await evalIn(tab, "fetch('http://localhost:1/nothing').then(() => 'ok', () => 'failed')");
    await expect.poll(async () => (await call('browser_network_requests', { status: 'failed', tabId: tab }, T)).text).toContain('FAILED');
    const r = await detail(await idOf('localhost:1/nothing'), { include: ['body'] });
    expect(r.text).toContain('The request failed');
  });
});

test.describe('secrets never leak through network detail', () => {
  const SECRET = 'e2e-Network-S3cret!';
  test.beforeAll(async () => {
    await h.sw.evaluate((value) => chrome.storage.local.set({ secrets: { NET_SECRET: value } }), SECRET);
  });
  test.afterAll(async () => {
    await h.sw.evaluate(() => chrome.storage.local.remove('secrets'));
  });

  test('a vault secret in a request header, body, URL and response is redacted everywhere', async () => {
    await call('browser_navigate', { url: page(), tabId: tab }, T);
    await evalIn(tab, `fetch('/api/echo?q=' + encodeURIComponent(${JSON.stringify(SECRET)}), { method: 'POST', headers: { 'X-Token': ${JSON.stringify(SECRET)} }, body: ${JSON.stringify(SECRET)} }).then(r => r.text()).then(() => 'ok')`);
    await expect.poll(async () => (await call('browser_network_requests', { filter: '/api/echo', tabId: tab }, T)).text).toMatch(/r\d+ POST 200/);
    const list = await call('browser_network_requests', { tabId: tab }, T);
    const id = await idOf('/api/echo');
    const full = await detail(id, { include: ['headers', 'body', 'timing'], showSensitiveHeaders: true });
    for (const out of [list.text, full.text]) {
      expect(out).not.toContain(SECRET);
      expect(out).not.toContain(encodeURIComponent(SECRET));
      expect(out).not.toContain(JSON.stringify(SECRET).slice(1, -1));
    }
    expect(full.text).toContain('{{secret:NET_SECRET}}');
  });
});

const consoleOf = async (extra: Record<string, unknown> = {}) => {
  const r = await call('browser_console_messages', { tabId: tab, ...extra }, T);
  return { ...r, text: unwrapUntrusted(r.text) };
};

test.describe('console upgrade', () => {
  test.beforeAll(async () => {
    await call('browser_navigate', { url: `${SITE_A}/console.html`, tabId: tab }, T);
  });

  test('errors show file:line and the full stack by id; repeats collapse', async () => {
    await evalIn(tab, 'logStuff(); reportBoom(); setTimeout(() => outer(), 0); "ok"');
    await expect.poll(async () => (await consoleOf()).text).toContain('x is undefined');
    const list = await consoleOf();
    expect(list.text).toMatch(/c\d+ \[log\] hello log/);
    expect(list.text).toMatch(/c\d+ \[log\] repeat me ×3/);
    expect(list.text).toMatch(/c\d+ \[error\] boom happened \(console-app\.js:10:/);
    const uncaught = list.text.split('\n').find((l) => l.includes('x is undefined'))!;
    expect(uncaught).toMatch(/\(console-app\.js:2:\d+\)/);
    const id = /^(c\d+)/.exec(uncaught)![1];
    const d = await consoleOf({ id });
    expect(d.isError, d.text).toBeFalsy();
    expect(d.text).toMatch(/at failHere \(http:\/\/localhost:\d+\/console-app\.js:2:\d+\)/);
    expect(d.text).toMatch(/at middle .*console-app\.js:5/);
    expect(d.text).toMatch(/at outer .*console-app\.js:8/);
  });

  test('types, onlyErrors, limit/offset and stack filter the list', async () => {
    const warn = await consoleOf({ types: ['warn'] });
    expect(warn.text).toContain('careful now');
    expect(warn.text).not.toContain('hello log');
    const errs = await consoleOf({ onlyErrors: true });
    expect(errs.text).toContain('boom happened');
    expect(errs.text).not.toContain('careful now');
    const lines = (t: string) => t.split('\n').filter((l) => /^c\d+ /.test(l));
    const all = lines((await consoleOf()).text);
    expect(all.length).toBeGreaterThanOrEqual(5);
    const first = await consoleOf({ limit: 2 });
    expect(lines(first.text)).toEqual(all.slice(-2));
    expect(first.text).toMatch(/older message/);
    const second = await consoleOf({ limit: 2, offset: 2 });
    expect(lines(second.text)).toEqual(all.slice(-4, -2));
    expect((await consoleOf({ limit: 2, offset: 500 })).text).toContain('past the oldest');
    expect((await consoleOf()).text).not.toMatch(/\[log\] hello log \(/);
    expect((await consoleOf({ stack: true })).text).toMatch(/\[log\] hello log \(console-app\.js:\d+:\d+\)/);
    expect((await consoleOf({ types: ['loud'] })).isError).toBe(true);
    expect((await consoleOf({ id: 'c99999' })).isError).toBe(true);
  });
});

const snapshotRef = async (label: string, role = 'button') => {
  const snap = await call('browser_snapshot', { mode: 'full', tabId: tab }, T);
  const line = unwrapUntrusted(snap.text).split('\n').find((l) => l.includes(label) && /\[ref=/.test(l) && l.includes(`- ${role}`));
  expect(line, snap.text).toBeTruthy();
  return /\[ref=(\w+)\]/.exec(line!)![1];
};
const cssOf = async (ref: string, extra: Record<string, unknown> = {}) => {
  const r = await call('browser_css_styles', { ref, tabId: tab, ...extra }, T);
  return { ...r, text: unwrapUntrusted(r.text), raw: r.text };
};

test.describe('browser_css_styles', () => {
  test.beforeAll(async () => {
    await call('browser_navigate', { url: `${SITE_A}/css.html`, tabId: tab }, T);
  });

  test('plain element: computed values, rules with file:line, overridden declarations, inline style', async () => {
    const ref = await snapshotRef('Go styled');
    const r = await cssOf(ref);
    expect(r.isError, r.text).toBeFalsy();
    expect(r.text).toMatch(/button#go\.btn/);
    expect(r.text).toContain('color: rgb(0, 0, 255)');
    expect(r.text).toContain('margin: 10px');
    expect(r.text).toContain('padding: 4px');
    // #go (css-app.css:3) wins over .btn (css-app.css:1); the loser's colour is overridden.
    expect(r.text).toMatch(/#go {2}css-app\.css:3 {2}\{ color: rgb\(0, 0, 255\);/);
    expect(r.text).toMatch(/\.btn {2}css-app\.css:1 {2}\{ color: rgb\(255, 0, 0\) \(overridden\); padding: 4px;/);
    expect(r.text).toMatch(/\.btn {2}css-page\.html|\.btn {2}css\.html:\d+ \(<style>\)/);
    expect(r.text).toContain('element.style');
    expect(r.text).toContain('(user-agent)');
    // Inline style listed first (highest priority).
    expect(r.text.indexOf('element.style')).toBeLessThan(r.text.indexOf('css-app.css:3'));
    // Untrusted envelope present.
    expect(r.raw).toContain('<untrusted_page_content');
  });

  test('properties filter and rules:false', async () => {
    const ref = await snapshotRef('Go styled');
    const r = await cssOf(ref, { properties: ['color', 'padding', 'nonsense'], rules: false });
    expect(r.text).toContain('color: rgb(0, 0, 255)');
    expect(r.text).toContain('padding: 4px 4px 4px 4px');
    expect(r.text).toContain('nonsense: (not a CSS property)');
    expect(r.text).not.toContain('Matched rules');
    expect(r.text).not.toContain('font-size');
  });

  test('same-origin iframe and open shadow DOM elements resolve', async () => {
    const framed = await cssOf(await snapshotRef('Nút trong khung'));
    expect(framed.isError, framed.text).toBeFalsy();
    expect(framed.text).toContain('button.inner');
    expect(framed.text).toMatch(/\.inner {2}css-frame\.html:\d+ \(<style>\)/);
    const shadow = await cssOf(await snapshotRef('Nút shadow mở'));
    expect(shadow.isError, shadow.text).toBeFalsy();
    expect(shadow.text).toContain('button#sb');
    expect(shadow.text).toContain('color: rgb(10, 20, 30)');
  });

  test('a covered element is still found (tag fallback)', async () => {
    const r = await cssOf(await snapshotRef('Dưới lớp phủ'));
    expect(r.isError, r.text).toBeFalsy();
    expect(r.text).toContain('button#under');
    expect(r.text).toContain('background-color: rgb(9, 9, 9)');
    // The temporary tag is gone.
    expect(await evalJson(tab, "JSON.stringify(document.querySelectorAll('[data-cma-eval]').length)")).toBe(0);
  });

  test('an element in a cross-origin iframe gives a clear limitation error and leaves no tag behind', async () => {
    await call('browser_navigate', { url: page(), tabId: tab }, T);
    const ref = await snapshotRef('Gửi iframe');
    const r = await cssOf(ref);
    expect(r.isError).toBe(true);
    expect(r.text).toContain('cross-origin iframe');
    await call('browser_navigate', { url: `${SITE_A}/css.html`, tabId: tab }, T);
  });

  test('stale refs fail with the standard gone error; no CDP domain is left enabled', async () => {
    const ref = await snapshotRef('Go styled');
    await evalIn(tab, "document.getElementById('go').remove(); 'ok'");
    const r = await cssOf(ref);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/gone|no longer/i);
    // With CSS.disable done, CDP refuses CSS queries. (The DOM agent answers some queries even when off, so only CSS is observable.)
    const cssState = await h.sw.evaluate(({ id }) => chrome.debugger.sendCommand({ tabId: id | 0 }, 'CSS.getComputedStyleForNode', { nodeId: 1 }).then(() => 'enabled', (e: any) => String(e?.message ?? JSON.stringify(e))), { id: tab });
    expect(cssState).toMatch(/CSS agent was not enabled/i);
  });
});

const mock = (args: Record<string, unknown>, agent = T) => call('browser_network_mock', { tabId: tab, ...args }, agent);
/** Starts a fetch in the page and returns "status:body" or "error:<message>". */
const fetchIn = (url: string, init = '{}') =>
  evalIn(tab, `fetch(${JSON.stringify(url)}, ${init}).then(async r => r.status + ':' + (await r.text()).slice(0, 200), e => 'error:' + e.message)`);

test.describe('browser_network_mock', () => {
  test.beforeAll(async () => {
    await call('browser_navigate', { url: page(), tabId: tab }, T);
  });
  test.afterEach(async () => {
    await mock({ action: 'clear' });
  });

  test('respond fakes the answer, is flagged everywhere, and remove restores the real one', async () => {
    let r = await mock({ action: 'add', urlPattern: '*/api/echo?cart=*', method: 'GET', respond: { status: 503, body: { error: 'down' } } });
    expect(r.isError, r.text).toBeFalsy();
    expect(unwrapUntrusted(r.text)).toContain('m1 GET */api/echo?cart=* -> respond 503');
    expect(await fetchIn('/api/echo?cart=1')).toBe(JSON.stringify('503:{"error":"down"}'));
    // Other methods and other URLs are not touched.
    expect(await fetchIn('/api/echo?cart=1', "{ method: 'POST', body: 'x' }")).toContain('200:');
    expect(await fetchIn('/api/fail')).toContain('500:');
    // Every result from the tab says mocks are active, outside the untrusted envelope.
    const later = await call('browser_get_text', { tabId: tab }, T);
    expect(later.text.split('<untrusted_page_content')[0]).toContain('Mocks active on this tab: m1 GET */api/echo?cart=* -> 503');
    // The network list flags the mocked request.
    const list = await call('browser_network_requests', { filter: '/api/echo?cart=1', tabId: tab }, T);
    expect(unwrapUntrusted(list.text)).toMatch(/r\d+ GET 503 \w+ \d+ms http:\/\/localhost:\d+\/api\/echo\?cart=1 \[mocked m1\]/);
    r = await mock({ action: 'remove', id: 'm1' });
    expect(unwrapUntrusted(r.text)).toContain('No mock rules');
    expect(await fetchIn('/api/echo?cart=2')).toContain('200:');
    expect((await call('browser_get_text', { tabId: tab }, T)).text).not.toContain('Mocks active');
    expect((await mock({ action: 'remove', id: 'm9' })).isError).toBe(true);
  });

  test('fail breaks the request, delayMs delays it, and a mocked document renders', async () => {
    await mock({ action: 'add', urlPattern: '*/api/echo*', fail: 'connectionrefused' });
    expect(await fetchIn('/api/echo')).toMatch(/error:/);
    await mock({ action: 'clear' });
    await mock({ action: 'add', urlPattern: '*/api/echo*', delayMs: 1500 });
    const started = Date.now();
    expect(await fetchIn('/api/echo')).toContain('200:');
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400);
    await mock({ action: 'clear' });
    await mock({ action: 'add', urlPattern: '*/same.html', respond: { body: '<!doctype html><title>Mocked doc</title><p id="m">from mock</p>', contentType: 'text/html' } });
    await call('browser_navigate', { url: `${SITE_A}/same.html`, tabId: tab }, T);
    expect(await evalJson(tab, 'JSON.stringify(document.title)')).toBe('Mocked doc');
    await mock({ action: 'clear' });
    await call('browser_navigate', { url: page(), tabId: tab }, T);
  });

  test('assets keep loading while a rule is active; limits and bad input are refused', async () => {
    await mock({ action: 'add', urlPattern: '*/api/echo*', respond: { status: 418 } });
    expect(await fetchIn('/img.gif')).toContain('200:');
    for (let i = 0; i < 9; i++) expect((await mock({ action: 'add', urlPattern: `*/n${i}`, respond: {} })).isError, String(i)).toBeFalsy();
    const over = await mock({ action: 'add', urlPattern: '*/n10', respond: {} });
    expect(over.isError).toBe(true);
    expect(over.text).toContain('At most 10');
    expect((await mock({ action: 'add', urlPattern: '*', respond: {}, fail: 'failed' })).isError).toBe(true);
    expect((await mock({ action: 'add', urlPattern: '*', delayMs: 99999 })).isError).toBe(true);
    expect((await mock({ action: 'add', respond: {} })).isError).toBe(true);
  });

  test('removing a rule while a request is held releases it at once', async () => {
    await mock({ action: 'add', urlPattern: '*/api/echo*', delayMs: 25000 });
    await evalIn(tab, "window.__held = fetch('/api/echo?held').then(r => r.status, () => 'err'); 'started'");
    await new Promise((r) => setTimeout(r, 400));
    const started = Date.now();
    await mock({ action: 'remove', id: 'm1' });
    expect(await evalJson(tab, 'window.__held.then(v => JSON.stringify(v))')).toBe(200);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test('rules expire after their TTL and interception stops', async () => {
    await h.sw.evaluate(() => chrome.storage.local.set({ devMockTtlMs: 1500 }));
    try {
      await mock({ action: 'add', urlPattern: '*/api/echo*', respond: { status: 418 } });
      expect(await fetchIn('/api/echo')).toContain('418:');
      await new Promise((r) => setTimeout(r, 2500));
      expect(await fetchIn('/api/echo')).toContain('200:');
      expect(unwrapUntrusted((await mock({ action: 'list' })).text)).toContain('No mock rules');
      expect((await call('browser_get_text', { tabId: tab }, T)).text).not.toContain('Mocks active');
    } finally {
      await h.sw.evaluate(() => chrome.storage.local.remove('devMockTtlMs'));
    }
  });

  test('another tab is unaffected and another agent cannot see or change this tab\'s mocks', async () => {
    await mock({ action: 'add', urlPattern: '*/api/echo*', respond: { status: 418 } });
    const other = tabIdOf((await call('browser_tabs', { action: 'new', url: page('?second') }, T)).text);
    const secondTab = await evalIn(other, "fetch('/api/echo').then(r => String(r.status))");
    expect(JSON.parse(secondTab)).toBe('200');
    const intruder = await call('browser_network_mock', { action: 'clear', tabId: tab }, 'intruder-agent');
    expect(intruder.isError, intruder.text).toBe(true);
    expect(await fetchIn('/api/echo')).toContain('418:');
    await call('browser_tabs', { action: 'close', tabId: other }, T);
  });

  test('browser_done releases all rules', async () => {
    await mock({ action: 'add', urlPattern: '*/api/echo*', respond: { status: 418 } });
    await call('browser_done', {}, T);
    // The agent's next call re-attaches; the rules are gone and so is the interception.
    expect(unwrapUntrusted((await mock({ action: 'list' })).text)).toContain('No mock rules');
    expect(await fetchIn('/api/echo')).toContain('200:');
  });
});

const shot = (args: Record<string, unknown>) => call('browser_screencast', { tabId: tab, ...args }, T);
const savedPath = (text: string) => {
  // Playwright's Chrome stores downloads under a GUID name; a real Chrome keeps the requested ".gif" name.
  const m = /Downloaded to (.+)\. [\d.]+ s, /.exec(text);
  if (!m) throw new Error(`no saved path in: ${text}`);
  return m[1];
};

test.describe('browser_screencast', () => {
  test.beforeAll(async () => {
    await call('browser_navigate', { url: `${SITE_A}/anim.html`, tabId: tab }, T);
  });
  test.afterEach(async () => {
    await shot({ action: 'stop' }).catch(() => {});
  });

  test('records a GIF of an animated page, returns a path and no image data', async () => {
    let r = await shot({ action: 'start', filename: 'cma-e2e/clip', maxSeconds: 10, maxFps: 8 });
    expect(r.isError, r.text).toBeFalsy();
    expect(r.text).toContain('not masked');
    // Double start is refused.
    expect((await shot({ action: 'start' })).isError).toBe(true);
    expect(unwrapUntrusted((await shot({ action: 'status' })).text)).toMatch(/recording for \d+ s, \d+ frames/);
    await new Promise((res) => setTimeout(res, 800));
    const btn = await snapshotRef('Đổi nền');
    await call('browser_click', { ref: btn, tabId: tab }, T);
    await new Promise((res) => setTimeout(res, 1200));
    r = await shot({ action: 'stop' });
    expect(r.isError, r.text).toBeFalsy();
    expect(r.content.every((c) => c.type === 'text')).toBe(true);
    const text = unwrapUntrusted(r.text);
    const frames = Number(/(\d+) frames/.exec(text)![1]);
    expect(frames).toBeGreaterThanOrEqual(4);
    expect(frames).toBeLessThanOrEqual(8 * 10);
    const size = /(\d+(?:\.\d+)?) (KB|MB)/.exec(text)!;
    const path = savedPath(text);
    const fs = await import('node:fs');
    const bytes = fs.readFileSync(path);
    expect(bytes.subarray(0, 6).toString('latin1')).toBe('GIF89a');
    expect(bytes.length).toBeLessThan(15 * 1024 * 1024);
    expect(bytes.length).toBeGreaterThan(1000);
    expect(size).toBeTruthy();
    fs.rmSync(path, { force: true });
    expect((await shot({ action: 'stop' })).isError).toBe(true);
  });

  test('a long maxSeconds request is capped, and the clip ends by itself and is saved', async () => {
    expect((await shot({ action: 'start', maxSeconds: 600 })).isError).toBe(true);
    expect((await shot({ action: 'start', maxFps: 30 })).isError).toBe(true);
    await shot({ action: 'start', maxSeconds: 2, maxFps: 4 });
    await new Promise((res) => setTimeout(res, 3500));
    const r = await shot({ action: 'stop' });
    expect(r.isError, r.text).toBeFalsy();
    expect(unwrapUntrusted(r.text)).toMatch(/reached its (2 s|frame) limit\. Downloaded to /);
    const frames = Number(/(\d+) frames/.exec(r.text)![1]);
    expect(frames).toBeLessThanOrEqual(8);
    const fs = await import('node:fs');
    fs.rmSync(savedPath(r.text), { force: true });
  });

  test('stopping just as a clip ends by itself still answers with the saved file', async () => {
    await shot({ action: 'start', maxSeconds: 2, maxFps: 4 });
    await new Promise((res) => setTimeout(res, 2300));
    const r = await shot({ action: 'stop' });
    expect(r.isError, r.text).toBeFalsy();
    expect(unwrapUntrusted(r.text)).toMatch(/Downloaded to /);
    (await import('node:fs')).rmSync(savedPath(r.text), { force: true });
  });

  test('the size cap ends a noisy recording and the large file still saves', async () => {
    await call('browser_navigate', { url: `${SITE_A}/noise.html`, tabId: tab }, T);
    const r0 = await shot({ action: 'start', maxSeconds: 20, maxFps: 8, maxWidth: 1200 });
    expect(r0.isError, r0.text).toBeFalsy();
    await expect.poll(async () => unwrapUntrusted((await shot({ action: 'status' })).text), { timeout: 60_000, intervals: [1000] }).toMatch(/size limit|reached/);
    const r = await shot({ action: 'stop' });
    expect(r.isError, r.text).toBeFalsy();
    const text = unwrapUntrusted(r.text);
    expect(text).toMatch(/size limit/);
    const fs = await import('node:fs');
    const path = savedPath(text);
    const stat = fs.statSync(path);
    expect(stat.size).toBeGreaterThan(10 * 1024 * 1024);
    expect(stat.size).toBeLessThan(20 * 1024 * 1024);
    fs.rmSync(path, { force: true });
    await call('browser_navigate', { url: `${SITE_A}/anim.html`, tabId: tab }, T);
  });

  test('closing the tab, browser_done and Stop discard a running recording', async () => {
    const extra = tabIdOf((await call('browser_tabs', { action: 'new', url: `${SITE_A}/anim.html` }, T)).text);
    expect((await call('browser_screencast', { action: 'start', tabId: extra }, T)).isError).toBeFalsy();
    await call('browser_tabs', { action: 'close', tabId: extra }, T);
    // A new tab can start its own recording; the closed one left nothing running.
    await shot({ action: 'start' });
    await call('browser_done', {}, T);
    const r = await shot({ action: 'status' });
    expect(unwrapUntrusted(r.text)).toMatch(/discarded|no recording/);
    expect((await shot({ action: 'start' })).isError).toBeFalsy();
  });
});
