// Pure helpers for the network / console tools: entry shapes, list lines, filters, header masking.
// No chrome.* here so unit tests can import it.

export interface Timing {
  requestTime?: number;
  dnsStart?: number;
  dnsEnd?: number;
  connectStart?: number;
  connectEnd?: number;
  sslStart?: number;
  sslEnd?: number;
  sendStart?: number;
  sendEnd?: number;
  receiveHeadersEnd?: number;
}

export interface NetworkEntry {
  /** CDP request id (a redirect hop gets "<id>:r<n>"). */
  id: string;
  /** Per-tab counter shown to the agent as "r12". */
  seq: number;
  method: string;
  url: string;
  type?: string;
  status?: number;
  failed?: string;
  /** Wall clock when the request started. */
  t: number;
  /** Monotonic ms (CDP timestamp * 1000) at request start / end, for the duration. */
  startTs?: number;
  endTs?: number;
  requestHeaders?: Record<string, string>;
  postData?: string;
  hasPostData?: boolean;
  responseHeaders?: Record<string, string>;
  mimeType?: string;
  timing?: Timing;
  encodedBytes?: number;
  initiator?: string;
  /** This hop answered with a redirect; it has no body. */
  redirect?: boolean;
  /** Set by browser_network_mock when a rule answered the request. */
  mocked?: string;
}

export const POST_DATA_LIMIT = 64 * 1024;

export const seqLabel = (seq: number) => `r${seq}`;

/** "r12" (or "12") -> 12, else undefined. */
export function parseSeq(id: string, prefix = 'r'): number | undefined {
  const m = new RegExp(`^${prefix}?(\\d+)$`, 'i').exec(id.trim());
  return m ? Number(m[1]) : undefined;
}

export const durationOf = (e: Pick<NetworkEntry, 'startTs' | 'endTs'>): number | undefined =>
  e.startTs !== undefined && e.endTs !== undefined ? Math.max(0, Math.round(e.endTs - e.startTs)) : undefined;

/** `r12 POST 500 xhr 134ms https://...` */
export function networkLine(e: NetworkEntry): string {
  const dur = durationOf(e);
  const status = e.status ?? (e.failed ? `FAILED ${e.failed}` : '…');
  const mocked = e.mocked ? ` [mocked ${e.mocked}]` : '';
  return [seqLabel(e.seq), e.method, status, e.type, dur !== undefined ? `${dur}ms` : undefined, e.url.slice(0, 300) + mocked].filter((p) => p !== undefined && p !== '').join(' ');
}

/** "4xx", "404", "failed", comma separated -> predicate; undefined input matches everything. */
export function statusMatcher(spec: unknown): ((e: Pick<NetworkEntry, 'status' | 'failed'>) => boolean) | string {
  if (spec === undefined || spec === '') return () => true;
  const parts = String(spec).toLowerCase().split(',').map((p) => p.trim()).filter(Boolean);
  const tests: ((e: Pick<NetworkEntry, 'status' | 'failed'>) => boolean)[] = [];
  for (const p of parts) {
    if (p === 'failed') tests.push((e) => !!e.failed);
    else if (p === 'pending') tests.push((e) => e.status === undefined && !e.failed);
    else if (/^[1-5]xx$/.test(p)) tests.push((e) => e.status !== undefined && Math.floor(e.status / 100) === Number(p[0]));
    else if (/^[1-5]\d\d$/.test(p)) tests.push((e) => e.status === Number(p));
    else return `status must be like "4xx", "404", "failed" or "pending" (comma separated), got "${p}".`;
  }
  return (e) => tests.some((t) => t(e));
}

const SENSITIVE = new Set(['authorization', 'cookie', 'set-cookie', 'proxy-authorization']);

/** One `name: value` per line; sensitive values read [hidden] unless `show`. */
export function formatHeaders(headers: Record<string, string> | undefined, show: boolean): string {
  const entries = Object.entries(headers ?? {});
  if (!entries.length) return '  (none captured)';
  return entries.map(([k, v]) => `  ${k}: ${!show && SENSITIVE.has(k.toLowerCase()) ? '[hidden]' : v}`).join('\n');
}

const part = (label: string, from?: number, to?: number) => (from !== undefined && to !== undefined && from >= 0 && to >= from ? `${label} ${Math.round(to - from)}ms` : undefined);

export function formatTiming(e: NetworkEntry): string {
  const t = e.timing;
  const bits = t
    ? [
        part('dns', t.dnsStart, t.dnsEnd),
        part('connect', t.connectStart, t.connectEnd),
        part('ssl', t.sslStart, t.sslEnd),
        part('send', t.sendStart, t.sendEnd),
        part('wait', t.sendEnd, t.receiveHeadersEnd),
      ].filter(Boolean)
    : [];
  const total = durationOf(e);
  if (total !== undefined) bits.push(`total ${total}ms`);
  return bits.length ? bits.join(' · ') : 'no timing captured';
}

export const isTextMime = (mime?: string) => !mime || /^(text\/|application\/(json|javascript|xml|x-www-form-urlencoded|x-javascript|ld\+json)|image\/svg)|\+(json|xml)$/i.test(mime);

/** Decoded byte size of a base64 string. */
export const base64Bytes = (b64: string) => Math.max(0, Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0));

/** Initiator "script app.js:42" from CDP's Network.Initiator. */
export function describeInitiator(init: any): string | undefined {
  if (!init) return undefined;
  const frame = init.stack?.callFrames?.[0];
  const url = frame?.url ?? init.url;
  const line = frame ? frame.lineNumber : init.lineNumber;
  return `${init.type ?? 'other'}${url ? ` ${url}${line !== undefined ? `:${Number(line) + 1}` : ''}` : ''}`.slice(0, 300);
}

export interface ConsoleFrame {
  fn: string;
  url: string;
  line: number;
  col: number;
}
export interface ConsoleEntry {
  /** Per-tab counter shown to the agent as "c7". */
  seq: number;
  level: string;
  text: string;
  url?: string;
  /** Wall clock of the last occurrence. */
  t: number;
  stack?: ConsoleFrame[];
  /** Consecutive repeats collapsed into this entry. */
  count: number;
  /** Frames dropped beyond MAX_FRAMES. */
  moreFrames?: number;
}

export const MAX_FRAMES = 10;

/** An error's `description` ends with its own "    at fn (url:l:c)" lines; with structured frames those are redundant. */
export const withoutStackLines = (description: string) => description.split('\n').filter((l) => !/^\s+at\s/.test(l)).join('\n');

/** Frames from CDP's Runtime.StackTrace (line/col shown 1-based). */
export function framesOf(stackTrace: any): { frames: ConsoleFrame[]; more: number } {
  const all: any[] = stackTrace?.callFrames ?? [];
  return {
    frames: all.slice(0, MAX_FRAMES).map((f) => ({ fn: f.functionName || '(anonymous)', url: f.url ?? '', line: Number(f.lineNumber ?? 0) + 1, col: Number(f.columnNumber ?? 0) + 1 })),
    more: Math.max(0, all.length - MAX_FRAMES),
  };
}

export const frameText = (f: ConsoleFrame) => `${(f.url.split('/').pop() || f.url || '<anonymous>').split('?')[0]}:${f.line}:${f.col}`;

/** Appends an entry or, when it repeats the previous one (level + text + top frame), bumps its count. */
export function pushConsole(list: ConsoleEntry[], next: Omit<ConsoleEntry, 'seq' | 'count'>, nextSeq: () => number): void {
  const last = list[list.length - 1];
  const sameTop = (a?: ConsoleFrame[], b?: ConsoleFrame[]) => (a?.[0]?.url ?? '') === (b?.[0]?.url ?? '') && a?.[0]?.line === b?.[0]?.line && a?.[0]?.col === b?.[0]?.col;
  if (last && last.level === next.level && last.text === next.text && sameTop(last.stack, next.stack)) {
    last.count++;
    last.t = next.t;
    return;
  }
  list.push({ ...next, seq: nextSeq(), count: 1 });
}

/** `c7 [error] TypeError: x ×3 (app.js:42:13)`; the top frame shows for errors, or for every level when `withStack`. */
export function consoleLine(e: ConsoleEntry, withStack: boolean): string {
  const top = e.stack?.[0];
  const showFrame = top && (e.level === 'error' || withStack);
  const where = showFrame ? ` (${frameText(top)})` : e.url ? ` (${e.url})` : '';
  return `c${e.seq} [${e.level}] ${e.text}${e.count > 1 ? ` ×${e.count}` : ''}${where}`;
}

export function consoleDetail(e: ConsoleEntry): string {
  const lines = [`c${e.seq} [${e.level}]${e.count > 1 ? ` ×${e.count}` : ''}`, e.text];
  if (e.url && !e.stack?.length) lines.push(`at ${e.url}`);
  for (const f of e.stack ?? []) lines.push(`  at ${f.fn} (${f.url || '<anonymous>'}:${f.line}:${f.col})`);
  if (e.moreFrames) lines.push(`  … ${e.moreFrames} more frames`);
  return lines.join('\n');
}

export const CONSOLE_TYPES = ['log', 'info', 'warn', 'error', 'debug'] as const;

/** Chrome's console levels grouped under the five agents see ("warning" -> warn, others -> log). */
export function levelGroup(level: string): string {
  if (level === 'warning') return 'warn';
  if ((CONSOLE_TYPES as readonly string[]).includes(level)) return level;
  return 'log';
}

/** `types` (or onlyErrors) -> allowed level groups, or undefined for no filter. */
export function consoleTypeFilter(types: unknown, onlyErrors: unknown): Set<string> | undefined | string {
  if (types !== undefined) {
    if (!Array.isArray(types)) return 'types must be an array of log, info, warn, error, debug.';
    const bad = types.find((t) => !(CONSOLE_TYPES as readonly string[]).includes(String(t)));
    if (bad !== undefined) return `Unknown console type "${String(bad)}". Use log, info, warn, error or debug.`;
    return new Set(types.map(String));
  }
  return onlyErrors ? new Set(['error']) : undefined;
}

/** offset counts back from the newest entry: offset 0 = the newest `limit`, offset 150 = the 150 before those. */
export function pageNewest<T>(items: T[], limit: number, offset: number): { page: T[]; hiddenOlder: number } {
  const end = Math.max(0, items.length - Math.max(0, offset));
  const start = Math.max(0, end - Math.max(1, limit));
  return { page: items.slice(start, end), hiddenOlder: start };
}
