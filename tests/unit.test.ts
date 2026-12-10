import { describe, expect, it } from 'vitest';
import { macCommands, parseShortcut } from '../extension/src/background/keys';
import { agentName } from '../extension/src/prompt-copy';
import { agentLabel, cleanName, GROUP_COLORS, LABEL_MAX, pickColor, uniqueLabel } from '../extension/src/background/tools/agent-id';
import { localAgentId } from '../shared/local-agent-id';
import { downloadFileName } from '../extension/src/background/tools/download-file-name';
import { Scheduler } from '../extension/src/background/tools/scheduler';
import { signDeviceToken, verifyDeviceToken } from '../worker/src/device-token';
import { newCode, normalizeCode } from '../worker/src/pairing';
import { TOOLS, TOOL_BY_NAME } from '../shared/tools';
import { checkCpuThrottling, checkExtraHeaders, mediaFeatures, parseGeolocation } from '../extension/src/background/tools/emulation-params';
import { consoleDetail, consoleLine, consoleTypeFilter, framesOf, levelGroup, pageNewest, pushConsole, withoutStackLines, type ConsoleEntry } from '../extension/src/background/devtools-format';
import { computedLines, describeElement, quadBox, ruleLines, sameBox, sourceLabel, type CssProp, type RuleView } from '../extension/src/background/css-format';
import { base64Bytes, describeInitiator, formatHeaders, formatTiming, isTextMime, networkLine, parseSeq, statusMatcher, type NetworkEntry } from '../extension/src/background/devtools-format';

const SECRET = 'unit-test-secret-0123456789abcdef0123';

describe('device tokens', () => {
  it('round-trips the device id', async () => {
    const token = await signDeviceToken(SECRET, 'Device-ABC');
    expect(await verifyDeviceToken(SECRET, token)).toBe('device-abc');
  });

  it('rejects a token signed with another secret', async () => {
    const token = await signDeviceToken('another-secret-0123456789abcdef0123', 'a@b.c');
    expect(await verifyDeviceToken(SECRET, token)).toBeNull();
  });

  it('rejects a tampered payload', async () => {
    const token = await signDeviceToken(SECRET, 'a@b.c');
    const [, sig] = token.split('.');
    const forged = btoa(JSON.stringify({ sub: 'boss@b.c', iat: 0, exp: 9e9 })).replace(/=+$/, '');
    expect(await verifyDeviceToken(SECRET, `${forged}.${sig}`)).toBeNull();
  });

  it('rejects an expired token', async () => {
    const token = await signDeviceToken(SECRET, 'a@b.c', Date.now() - 400 * 24 * 3600 * 1000);
    expect(await verifyDeviceToken(SECRET, token)).toBeNull();
  });

  it('rejects garbage', async () => {
    expect(await verifyDeviceToken(SECRET, 'not-a-token')).toBeNull();
    expect(await verifyDeviceToken(SECRET, '')).toBeNull();
  });
});

describe('connection codes', () => {
  it('generates readable codes', () => {
    for (let i = 0; i < 50; i++) expect(newCode()).toMatch(/^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
  });
  it('accepts sloppy typing and rejects junk', () => {
    expect(normalizeCode('k7qx2 mn4pd')).toBe('K7QX2-MN4PD');
    expect(normalizeCode('K7QX2MN4PD')).toBe('K7QX2-MN4PD');
    expect(normalizeCode('K7QX2-MN4P')).toBeNull();
    expect(normalizeCode('K7QX2-MN4P0')).toBeNull(); // 0 is not in the alphabet
  });
});

describe('shortcuts', () => {
  it('parses modifiers and keys', () => {
    const s = parseShortcut('Control+Shift+K');
    expect(s.modifiers).toEqual(['Control', 'Shift']);
    expect(s.key.code).toBe('KeyK');
    expect(parseShortcut('Enter').key.keyCode).toBe(13);
    expect(parseShortcut('cmd+a').modifiers).toEqual(['Meta']);
    expect(parseShortcut('Control++').key.key).toBe('+');
  });
  it('rejects unknown names with a helpful message', () => {
    expect(() => parseShortcut('Hyper+K')).toThrow(/Unknown modifier/);
    expect(() => parseShortcut('Banana')).toThrow(/Unknown key/);
  });
  it('maps macOS editing shortcuts to commands', () => {
    expect(macCommands(['Meta'], parseShortcut('a').key)).toEqual(['selectAll']);
    expect(macCommands(['Meta', 'Shift'], parseShortcut('z').key)).toEqual(['redo']);
    expect(macCommands(['Control'], parseShortcut('a').key)).toBeUndefined();
  });
});

describe('tool catalog', () => {
  it('has unique, spec-valid names and object schemas', () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of TOOLS) {
      expect(t.name).toMatch(/^[A-Za-z0-9_.-]{1,128}$/);
      expect((t.inputSchema as { type: string }).type).toBe('object');
      expect(t.description.length).toBeGreaterThan(20);
    }
  });
});

/** A task the test finishes by hand, recording when it starts. */
function controlled(log: string[], name: string) {
  let finish!: (v?: unknown) => void;
  let fail!: (e: unknown) => void;
  const done = new Promise((res, rej) => {
    finish = res;
    fail = rej;
  });
  return { task: () => (log.push(`start ${name}`), done), finish: () => finish(name), fail: (e: unknown) => fail(e) };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('scheduler', () => {
  it('runs tasks on different lanes at the same time', async () => {
    const log: string[] = [];
    const s = new Scheduler(6);
    const a = controlled(log, 'a');
    const b = controlled(log, 'b');
    const pa = s.run('tab:1', a.task);
    const pb = s.run('tab:2', b.task);
    await tick();
    expect(log).toEqual(['start a', 'start b']);
    a.finish();
    b.finish();
    await Promise.all([pa, pb]);
  });

  it('runs tasks on one lane strictly in arrival order', async () => {
    const log: string[] = [];
    const s = new Scheduler(6);
    const [a, b, c] = ['a', 'b', 'c'].map((n) => controlled(log, n));
    const all = [s.run('tab:1', a.task), s.run('tab:1', b.task), s.run('tab:1', c.task)];
    await tick();
    expect(log).toEqual(['start a']);
    a.finish();
    await tick();
    expect(log).toEqual(['start a', 'start b']);
    b.finish();
    await tick();
    c.finish();
    await Promise.all(all);
    expect(log).toEqual(['start a', 'start b', 'start c']);
  });

  it('lets other lanes pass a busy lane without breaking order inside it', async () => {
    const log: string[] = [];
    const s = new Scheduler(6);
    const [a1, a2, b1] = [controlled(log, 'a1'), controlled(log, 'a2'), controlled(log, 'b1')];
    const all = [s.run('a', a1.task), s.run('a', a2.task), s.run('b', b1.task)];
    await tick();
    expect(log).toEqual(['start a1', 'start b1']); // a2 waits for a1, b1 does not
    a1.finish();
    b1.finish();
    await tick();
    a2.finish();
    await Promise.all(all);
    expect(log).toEqual(['start a1', 'start b1', 'start a2']);
  });

  it('never runs more than the cap and starts waiting lanes as slots free up', async () => {
    const log: string[] = [];
    const s = new Scheduler(2);
    const tasks = [1, 2, 3, 4].map((n) => controlled(log, `t${n}`));
    const all = tasks.map((t, i) => s.run(`lane${i}`, t.task));
    await tick();
    expect(log).toEqual(['start t1', 'start t2']);
    expect(s.stats).toEqual({ running: 2, queued: 2 });
    tasks[1].finish();
    await tick();
    expect(log).toEqual(['start t1', 'start t2', 'start t3']);
    tasks[0].finish();
    tasks[2].finish();
    await tick();
    tasks[3].finish();
    await Promise.all(all);
    expect(s.stats).toEqual({ running: 0, queued: 0 });
  });

  it('keeps going after a task fails and passes the error to its caller only', async () => {
    const log: string[] = [];
    const s = new Scheduler(6);
    const bad = controlled(log, 'bad');
    const next = controlled(log, 'next');
    const pBad = s.run('tab:1', bad.task);
    const pNext = s.run('tab:1', next.task);
    await tick();
    bad.fail(new Error('boom'));
    await expect(pBad).rejects.toThrow('boom');
    await tick();
    expect(log).toEqual(['start bad', 'start next']);
    next.finish();
    await expect(pNext).resolves.toBe('next');
    await expect(s.run('tab:1', () => { throw new Error('sync'); })).rejects.toThrow('sync');
    await expect(s.run('tab:1', async () => 'still works')).resolves.toBe('still works');
  });

  it('cancels only the tasks that have not started', async () => {
    const log: string[] = [];
    const s = new Scheduler(6);
    const running = controlled(log, 'running');
    const waiting = controlled(log, 'waiting');
    const pRunning = s.run('tab:1', running.task);
    const pWaiting = s.run('tab:1', waiting.task);
    await tick();
    const caught = pWaiting.catch((e: Error) => e.message);
    expect(s.cancelPending(new Error('stopped'))).toBe(1);
    expect(await caught).toBe('stopped');
    running.finish();
    await expect(pRunning).resolves.toBe('running');
    expect(log).toEqual(['start running']);
  });

  it('can drop only one owner\'s waiting tasks, leaving other agents queued', async () => {
    const log: string[] = [];
    const s = new Scheduler(6);
    const running = controlled(log, 'running');
    const pRunning = s.run('tab:1', running.task, 'a');
    const pMine = s.run('tab:1', controlled(log, 'mine').task, 'a').catch((e: Error) => e.message);
    const theirs = controlled(log, 'theirs');
    const pTheirs = s.run('tab:1', theirs.task, 'b');
    await tick();
    expect(s.cancelPending(new Error('stopped'), 'a')).toBe(1);
    expect(await pMine).toBe('stopped');
    running.finish();
    await tick();
    theirs.finish();
    await expect(pRunning).resolves.toBe('running');
    await expect(pTheirs).resolves.toBe('theirs');
    expect(log).toEqual(['start running', 'start theirs']);
  });

  it('gives up on a never-settling task when its signal fires, freeing its lane and slot', async () => {
    const s = new Scheduler(1);
    const deadline = new AbortController();
    const stuck = s.run('agent:a', () => new Promise(() => {}), 'a', deadline.signal);
    const next = s.run('agent:a', async () => 'list');
    const otherLane = s.run('agent:b', async () => 'other');
    await tick();
    expect(s.stats).toEqual({ running: 1, queued: 2 });
    deadline.abort(new Error('too slow'));
    await expect(stuck).rejects.toThrow('too slow');
    await expect(next).resolves.toBe('list');
    await expect(otherLane).resolves.toBe('other');
    expect(s.stats).toEqual({ running: 0, queued: 0 });
  });

  it('ignores a given-up task that settles later and does not free its slot twice', async () => {
    const log: string[] = [];
    const s = new Scheduler(1);
    const late = controlled(log, 'late');
    const cancel = new AbortController();
    const pLate = s.run('tab:1', late.task, 'a', cancel.signal).catch((e: Error) => e.message);
    await tick();
    cancel.abort(new Error('cancelled'));
    expect(await pLate).toBe('cancelled');
    const blocker = controlled(log, 'blocker');
    const pBlocker = s.run('tab:1', blocker.task);
    const pAfter = s.run('tab:2', async () => 'after');
    await tick();
    late.finish(); // the abandoned task finishes while the blocker holds the only slot
    await tick();
    expect(s.stats).toEqual({ running: 1, queued: 1 });
    blocker.finish();
    await expect(pBlocker).resolves.toBe('blocker');
    await expect(pAfter).resolves.toBe('after');
    expect(s.stats).toEqual({ running: 0, queued: 0 });
  });

  it('drops a queued task whose signal fires, and refuses one whose signal already fired', async () => {
    const log: string[] = [];
    const s = new Scheduler(6);
    const first = controlled(log, 'first');
    const pFirst = s.run('tab:1', first.task);
    const cancel = new AbortController();
    const pQueued = s.run('tab:1', controlled(log, 'queued').task, 'a', cancel.signal).catch((e: Error) => e.message);
    cancel.abort(new Error('cancelled'));
    expect(await pQueued).toBe('cancelled');
    await expect(s.run('tab:2', async () => 'x', 'a', cancel.signal)).rejects.toThrow('cancelled');
    first.finish();
    await expect(pFirst).resolves.toBe('first');
    expect(log).toEqual(['start first']);
  });

  it('serializes a burst of tasks per lane while lanes overlap', async () => {
    const s = new Scheduler(6);
    const active = new Map<string, number>();
    let overlapInLane = false;
    let maxTotal = 0;
    const work = (lane: string) => async () => {
      active.set(lane, (active.get(lane) ?? 0) + 1);
      if (active.get(lane)! > 1) overlapInLane = true;
      maxTotal = Math.max(maxTotal, [...active.values()].reduce((x, y) => x + y, 0));
      await new Promise((r) => setTimeout(r, 3));
      active.set(lane, active.get(lane)! - 1);
    };
    await Promise.all(Array.from({ length: 60 }, (_, i) => s.run(`tab:${i % 4}`, work(`tab:${i % 4}`))));
    expect(overlapInLane).toBe(false);
    expect(maxTotal).toBeGreaterThan(1);
    expect(maxTotal).toBeLessThanOrEqual(4);
  });
});

describe('saved file names', () => {
  it('keeps subfolders inside Downloads and forces the real extension', () => {
    expect(downloadFileName('jira/ABC-123 evidence.png', 'screenshot', '.jpg')).toBe('jira/ABC-123 evidence.jpg');
    expect(downloadFileName('shot', 'screenshot', '.jpg')).toBe('shot.jpg');
    expect(downloadFileName(undefined, 'page', '.pdf')).toBe('page.pdf');
    expect(downloadFileName('report.pdf', 'page', '.pdf')).toBe('report.pdf');
  });

  it('never leaves the Downloads folder or uses invalid characters', () => {
    expect(downloadFileName('../../etc/passwd', 'screenshot', '.jpg')).toBe('etc/passwd.jpg');
    expect(downloadFileName('/abs\\win\\a:b?.jpg', 'screenshot', '.jpg')).toBe('abs/win/a_b_.jpg');
    expect(downloadFileName('folder/', 'screenshot', '.jpg')).toBe('folder.jpg');
    expect(downloadFileName('.hidden', 'screenshot', '.jpg')).toBe('hidden.jpg');
    expect(downloadFileName('..', 'screenshot', '.jpg')).toBe('screenshot.jpg');
  });
});

describe('agent identity', () => {
  it('shows a short readable label per kind of id', () => {
    expect(agentLabel('local:claude-code')).toBe('claude-code');
    expect(agentLabel('ChatGPT#9f8e7d6c')).toBe('ChatGPT');
    expect(agentLabel('default')).toBe('AI');
    expect(agentLabel('a-very-long-agent-name-indeed-and-more')).toHaveLength(LABEL_MAX);
    expect(agentLabel('  ')).toBe('agent');
  });

  it('labels a local agent by its working folder until it names itself', () => {
    expect(agentLabel('local:claude-code/sbb-dev#1a2b3c4d')).toBe('sbb-dev');
    expect(agentLabel('local:claude-ai#1a2b3c4d')).toBe('claude-ai');
  });

  it('gives each local server process its own id, carrying the project folder', () => {
    const home = '/Users/me';
    const a = localAgentId('claude-code', '/Users/me/work/sbb-dev', home, 'aaaa1111');
    const b = localAgentId('claude-code', '/Users/me/work/sbb-dev', home, 'bbbb2222');
    expect(a).toBe('local:claude-code/sbb-dev#aaaa1111');
    expect(a).not.toBe(b);
    // Separator characters in folder or client names cannot break the format.
    expect(agentLabel(localAgentId('my client', '/x/feat#12 v2/', home, 'c'))).toBe('feat-12-v2');
    // Apps started from the dock run in "/" or the home folder: labelled by the client instead.
    expect(agentLabel(localAgentId('claude-ai', '/', home, 'd'))).toBe('claude-ai');
    expect(agentLabel(localAgentId('claude-ai', '/Users/me/', home, 'e'))).toBe('claude-ai');
  });

  it('cleans names agents choose and keeps live group titles unique', () => {
    expect(cleanName('  Checkout\n  bug ')).toBe('Checkout bug');
    expect(cleanName('Fake·2')).toBe('Fake');
    expect(cleanName(`${'z'.repeat(LABEL_MAX - 3)}·12345`)).not.toMatch(/·\d+$/); // no suffix faked by clipping
    expect(cleanName('say "hi" <b>')).toBe('say hi b');
    expect(cleanName('   ')).toBe('');
    expect(cleanName(42)).toBe('');
    expect(cleanName('x'.repeat(80))).toHaveLength(LABEL_MAX);
    expect(uniqueLabel('sbb-dev', [])).toBe('sbb-dev');
    expect(uniqueLabel('sbb-dev', ['sbb-dev'])).toBe('sbb-dev·2');
    expect(uniqueLabel('sbb-dev', ['sbb-dev', 'sbb-dev·2'])).toBe('sbb-dev·3');
    const long = 'y'.repeat(LABEL_MAX);
    const second = uniqueLabel(long, [long]);
    expect(second).toHaveLength(LABEL_MAX);
    expect(second.endsWith('·2')).toBe(true);
  });

  it('gives an agent the same colour every time and avoids colours in use', () => {
    expect(pickColor('ChatGPT#1', [])).toBe(pickColor('ChatGPT#1', []));
    const first = pickColor('x', []);
    const second = pickColor('x', [first]);
    expect(second).not.toBe(first);
    const used = GROUP_COLORS.slice(0, 8);
    expect(used).not.toContain(pickColor('y', used));
    expect(GROUP_COLORS).toContain(pickColor('y', [...GROUP_COLORS])); // all taken: still a valid colour
  });
});

describe('tool catalog for agents', () => {
  it('has the new tools with strict schemas', () => {
    for (const name of ['browser_find', 'browser_extract', 'browser_pdf', 'browser_emulate', 'browser_cookies', 'browser_history', 'browser_windows', 'browser_select_text', 'browser_clipboard']) {
      const tool = TOOL_BY_NAME.get(name)!;
      expect(tool, name).toBeDefined();
      expect((tool.inputSchema as { additionalProperties: boolean }).additionalProperties).toBe(false);
    }
  });

  it('marks pure reads read-only and everything that changes state as not', () => {
    for (const name of ['browser_snapshot', 'browser_find', 'browser_extract', 'browser_history', 'browser_get_text', 'browser_screenshot']) {
      expect(TOOL_BY_NAME.get(name)!.readOnly, name).toBe(true);
    }
    for (const name of ['browser_click', 'browser_type', 'browser_cookies', 'browser_emulate', 'browser_windows', 'browser_pdf', 'browser_clipboard']) {
      expect(TOOL_BY_NAME.get(name)!.readOnly, name).toBe(false);
    }
  });

  it('lets every tab-bound tool take a tabId', () => {
    for (const name of ['browser_snapshot', 'browser_click', 'browser_find', 'browser_extract', 'browser_pdf', 'browser_emulate', 'browser_wait_for']) {
      expect((TOOL_BY_NAME.get(name)!.inputSchema as { properties: Record<string, unknown> }).properties.tabId, name).toBeDefined();
    }
  });
});

describe('agentName', () => {
  it('makes agent ids readable', () => {
    expect(agentName('claude-code')).toBe('Claude Code');
    expect(agentName('local:cursor')).toBe('Cursor');
    expect(agentName('local:claude-code')).toBe('Claude Code');
    expect(agentName('ChatGPT#9f8e7d6c')).toBe('ChatGPT');
    expect(agentName('my_agent.v2#1')).toBe('My Agent V2');
    expect(agentName('default')).toBe('AI');
    expect(agentName('  ')).toBe('AI');
    expect(agentName('a'.repeat(60))).toHaveLength(30);
  });
});

describe('browser_emulate input checks', () => {
  it('parses geolocation and rejects out-of-range values', () => {
    expect(parseGeolocation('21.0285, 105.8542')).toEqual({ latitude: 21.0285, longitude: 105.8542 });
    expect(parseGeolocation('-33.9,151.2')).toEqual({ latitude: -33.9, longitude: 151.2 });
    expect(typeof parseGeolocation('91,0')).toBe('string');
    expect(typeof parseGeolocation('0,181')).toBe('string');
    expect(typeof parseGeolocation('somewhere')).toBe('string');
  });

  it('validates header maps', () => {
    expect(checkExtraHeaders({})).toBeNull();
    expect(checkExtraHeaders({ 'X-Test': 'a' })).toBeNull();
    expect(checkExtraHeaders({ 'X-Test': 1 })).toContain('string');
    expect(checkExtraHeaders({ 'bad name': 'a' })).toContain('Invalid header name');
    expect(checkExtraHeaders(['x'])).toContain('object');
    expect(checkExtraHeaders(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`h${i}`, 'v'])))).toContain('at most');
  });

  it('validates CPU throttling', () => {
    expect(checkCpuThrottling(4)).toBeNull();
    expect(checkCpuThrottling(1)).toBeNull();
    expect(checkCpuThrottling(0.5)).not.toBeNull();
    expect(checkCpuThrottling(Infinity)).not.toBeNull();
    expect(checkCpuThrottling('4')).not.toBeNull();
  });

  it('merges every media feature into one list so none is dropped', () => {
    const list = mediaFeatures({ colorScheme: 'dark', reducedMotion: 'reduce' });
    expect(list).toContainEqual({ name: 'prefers-color-scheme', value: 'dark' });
    expect(list).toContainEqual({ name: 'prefers-reduced-motion', value: 'reduce' });
    expect(list).toContainEqual({ name: 'forced-colors', value: '' });
    expect(list).toHaveLength(4);
  });

  it('declares the new emulate parameters and keeps the schema strict', () => {
    const schema = TOOL_BY_NAME.get('browser_emulate')!.inputSchema as { properties: Record<string, unknown>; additionalProperties: boolean };
    for (const k of ['cpuThrottling', 'geolocation', 'reducedMotion', 'forcedColors', 'contrast', 'extraHeaders']) expect(schema.properties).toHaveProperty(k);
    expect(schema.additionalProperties).toBe(false);
  });
});

describe('network detail helpers', () => {
  const entry = (over: Partial<NetworkEntry> = {}): NetworkEntry => ({ id: 'X', seq: 12, method: 'POST', url: 'https://a.test/api', type: 'XHR', status: 500, t: 0, startTs: 1000, endTs: 1134, ...over });

  it('formats a list line with id first and the duration before the URL', () => {
    expect(networkLine(entry())).toBe('r12 POST 500 XHR 134ms https://a.test/api');
    expect(networkLine(entry({ status: undefined, failed: 'net::ERR_X', endTs: undefined, type: undefined }))).toBe('r12 POST FAILED net::ERR_X https://a.test/api');
    expect(networkLine(entry({ mocked: 'm1' }))).toContain('[mocked m1]');
  });

  it('parses ids and status filters', () => {
    expect(parseSeq('r12')).toBe(12);
    expect(parseSeq('12')).toBe(12);
    expect(parseSeq('abc')).toBeUndefined();
    const is4xx = statusMatcher('4xx') as (e: any) => boolean;
    expect(is4xx({ status: 404 })).toBe(true);
    expect(is4xx({ status: 500 })).toBe(false);
    const multi = statusMatcher('failed, 500') as (e: any) => boolean;
    expect(multi({ failed: 'x' })).toBe(true);
    expect(multi({ status: 500 })).toBe(true);
    expect(multi({ status: 200 })).toBe(false);
    expect(typeof statusMatcher('nope')).toBe('string');
    expect((statusMatcher(undefined) as (e: any) => boolean)({})).toBe(true);
  });

  it('hides sensitive header values unless asked', () => {
    const headers = { Authorization: 'Bearer abc', cookie: 'sid=1', 'Set-Cookie': 'a=b', 'Content-Type': 'text/plain' };
    const masked = formatHeaders(headers, false);
    expect(masked).not.toMatch(/Bearer abc|sid=1|a=b/);
    expect(masked).toContain('Authorization: [hidden]');
    expect(masked).toContain('Content-Type: text/plain');
    expect(formatHeaders(headers, true)).toContain('Bearer abc');
    expect(formatHeaders(undefined, false)).toContain('none captured');
  });

  it('formats timing, initiator and binary sizes', () => {
    expect(formatTiming(entry({ timing: { dnsStart: 0, dnsEnd: 3, sendStart: 5, sendEnd: 6, receiveHeadersEnd: 50 } }))).toBe('dns 3ms · send 1ms · wait 44ms · total 134ms');
    expect(formatTiming(entry({ endTs: undefined }))).toBe('no timing captured');
    expect(describeInitiator({ type: 'script', stack: { callFrames: [{ url: 'http://a/app.js', lineNumber: 41 }] } })).toBe('script http://a/app.js:42');
    expect(base64Bytes('QUJD')).toBe(3);
    expect(base64Bytes('QUI=')).toBe(2);
    expect(isTextMime('application/json')).toBe(true);
    expect(isTextMime('image/png')).toBe(false);
  });
});

describe('console helpers', () => {
  const frames = (line = 42) => [{ fn: 'f', url: 'http://a.test/js/app.js?v=1', line, col: 13 }];
  const seqGen = () => {
    let n = 0;
    return () => ++n;
  };

  it('collapses consecutive duplicates (level + text + top frame) and keeps distinct ones apart', () => {
    const list: ConsoleEntry[] = [];
    const next = seqGen();
    const add = (level: string, text: string, stack?: any) => pushConsole(list, { level, text, t: 1, stack }, next);
    add('log', 'a');
    add('log', 'a');
    add('log', 'a');
    add('warning', 'a');
    add('log', 'a');
    add('error', 'x', frames(1));
    add('error', 'x', frames(2));
    expect(list.map((e) => [e.level, e.count])).toEqual([['log', 3], ['warning', 1], ['log', 1], ['error', 1], ['error', 1]]);
    expect(list.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('renders lines: id, repeat count, top frame for errors only unless stack is on', () => {
    const err: ConsoleEntry = { seq: 7, level: 'error', text: 'TypeError: x is undefined', t: 0, count: 3, stack: frames() };
    expect(consoleLine(err, false)).toBe('c7 [error] TypeError: x is undefined ×3 (app.js:42:13)');
    const log: ConsoleEntry = { seq: 8, level: 'log', text: 'hi', t: 0, count: 1, stack: frames() };
    expect(consoleLine(log, false)).toBe('c8 [log] hi');
    expect(consoleLine(log, true)).toBe('c8 [log] hi (app.js:42:13)');
    expect(consoleDetail({ ...err, moreFrames: 4 })).toContain('… 4 more frames');
    expect(consoleDetail(err)).toContain('at f (http://a.test/js/app.js?v=1:42:13)');
  });

  it('caps frames at 10 and reports the rest', () => {
    const many = { callFrames: Array.from({ length: 14 }, (_, i) => ({ functionName: `f${i}`, url: 'u', lineNumber: i, columnNumber: 0 })) };
    const { frames: f, more } = framesOf(many);
    expect(f).toHaveLength(10);
    expect(more).toBe(4);
    expect(f[0].line).toBe(1);
  });

  it('maps type filters and keeps onlyErrors working', () => {
    expect([...(consoleTypeFilter(['warn'], false) as Set<string>)]).toEqual(['warn']);
    expect([...(consoleTypeFilter(undefined, true) as Set<string>)]).toEqual(['error']);
    expect(consoleTypeFilter(undefined, false)).toBeUndefined();
    expect(typeof consoleTypeFilter(['loud'], false)).toBe('string');
    expect(levelGroup('warning')).toBe('warn');
    expect(levelGroup('table')).toBe('log');
  });

  it('pages from the newest entry back, within bounds', () => {
    const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(pageNewest(items, 3, 0)).toEqual({ page: [8, 9, 10], hiddenOlder: 7 });
    expect(pageNewest(items, 3, 3)).toEqual({ page: [5, 6, 7], hiddenOlder: 4 });
    expect(pageNewest(items, 3, 9)).toEqual({ page: [1], hiddenOlder: 0 });
    expect(pageNewest(items, 3, 50).page).toEqual([]);
    expect(pageNewest(items, 100, 0).page).toHaveLength(10);
  });
});

describe('error descriptions', () => {
  it('drops the stack lines that structured frames replace', () => {
    expect(withoutStackLines('TypeError: x\n    at f (http://a/app.js:2:9)\n    at g (http://a/app.js:5:3)')).toBe('TypeError: x');
    expect(withoutStackLines('Error: multi\nline message')).toBe('Error: multi\nline message');
  });
});

describe('css formatting', () => {
  const prop = (name: string, value: string, extra: Partial<CssProp> = {}): CssProp => ({ name, value, ...extra });
  const rule = (selector: string, props: CssProp[], source = 'a.css:1'): RuleView => ({ selector, source, origin: 'regular', props });

  it('drops default computed values from the curated list but shows requested ones', () => {
    const computed = [
      { name: 'display', value: 'block' }, { name: 'position', value: 'static' }, { name: 'color', value: 'rgb(1, 2, 3)' },
      { name: 'opacity', value: '1' }, { name: 'margin-top', value: '0px' }, { name: 'margin-right', value: '0px' }, { name: 'margin-bottom', value: '0px' }, { name: 'margin-left', value: '0px' },
      { name: 'padding-top', value: '4px' }, { name: 'padding-right', value: '4px' }, { name: 'padding-bottom', value: '4px' }, { name: 'padding-left', value: '4px' },
      { name: 'z-index', value: '5' },
    ];
    const lines = computedLines(computed);
    expect(lines).toContain('display: block');
    expect(lines).toContain('color: rgb(1, 2, 3)');
    expect(lines).toContain('padding: 4px');
    expect(lines).toContain('z-index: 5');
    expect(lines.join('\n')).not.toMatch(/position|opacity|margin/);
    expect(computedLines(computed, ['position', 'margin', 'nope'])).toEqual(['position: static', 'margin: 0px 0px 0px 0px', 'nope: (not a CSS property)']);
  });

  it('orders rules highest priority first and marks losing declarations as overridden', () => {
    const lines = ruleLines([
      rule('.btn', [prop('color', 'red'), prop('padding', '4px')], 'a.css:1'),
      rule('#go', [prop('color', 'blue')], 'a.css:3'),
      rule('element.style', [prop('margin', '10px')], '(inline)'),
    ]);
    expect(lines[0]).toContain('element.style');
    expect(lines[1]).toContain('#go');
    expect(lines[2]).toBe('.btn  a.css:1  { color: red (overridden); padding: 4px; }');
  });

  it('lets !important beat a later normal declaration, and ignores disabled ones', () => {
    const lines = ruleLines([rule('a', [prop('color', 'red', { important: true })]), rule('b', [prop('color', 'blue'), prop('top', '1px', { disabled: true })])]);
    expect(lines[1]).toContain('color: red !important;');
    expect(lines[0]).toBe('b  a.css:1  { color: blue (overridden); }');
  });

  it('describes elements, sources and boxes', () => {
    expect(describeElement('button', ['id', 'go', 'class', 'btn primary', 'type', 'submit'])).toBe('button#go.btn.primary');
    expect(describeElement('div')).toBe('div');
    expect(sourceLabel({ sourceURL: 'http://a/x/app.css?v=2' }, 11)).toBe('app.css:12');
    expect(sourceLabel({ sourceURL: 'http://a/page.html', isInline: true, startLine: 4 }, 1)).toBe('page.html:6 (<style>)');
    expect(quadBox([10, 20, 110, 20, 110, 60, 10, 60])).toEqual({ x: 10, y: 20, width: 100, height: 40 });
    expect(sameBox({ x: 10, y: 20, width: 100, height: 40 }, { x: 11, y: 19, width: 101, height: 40 })).toBe(true);
    expect(sameBox({ x: 10, y: 20, width: 100, height: 40 }, { x: 10, y: 20, width: 300, height: 40 })).toBe(false);
  });
});
