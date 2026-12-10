// Pure rule handling for browser_network_mock (no chrome.* so unit tests can import it).

export const MAX_RULES = 10;
export const DEFAULT_TTL_MS = 10 * 60_000;
export const MAX_DELAY_MS = 30_000;
export const MAX_BODY_BYTES = 1_000_000;

/** Network.ErrorReason values an agent may ask for, by lower-case name. */
export const FAIL_REASONS: Record<string, string> = {
  failed: 'Failed',
  aborted: 'Aborted',
  timedout: 'TimedOut',
  accessdenied: 'AccessDenied',
  connectionclosed: 'ConnectionClosed',
  connectionreset: 'ConnectionReset',
  connectionrefused: 'ConnectionRefused',
  connectionaborted: 'ConnectionAborted',
  connectionfailed: 'ConnectionFailed',
  namenotresolved: 'NameNotResolved',
  internetdisconnected: 'InternetDisconnected',
  addressunreachable: 'AddressUnreachable',
  blockedbyclient: 'BlockedByClient',
};

/** Glob over the full URL: `*` matches anything, every other character is literal. */
export function globToRegExp(pattern: string): RegExp {
  return new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's');
}

export interface RespondSpec {
  status?: unknown;
  headers?: unknown;
  body?: unknown;
  contentType?: unknown;
}

export interface Action {
  kind: 'respond' | 'fail' | 'delay';
  status?: number;
  headers?: Record<string, string>;
  /** Body text, already stringified. */
  body?: string;
  contentType?: string;
  reason?: string;
  delayMs?: number;
}

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** Exactly one of respond / fail / delayMs, validated. Returns the action or an error message for the agent. */
export function parseAction(args: { respond?: unknown; fail?: unknown; delayMs?: unknown }): Action | string {
  const given = [args.respond !== undefined, args.fail !== undefined, args.delayMs !== undefined].filter(Boolean).length;
  if (given !== 1) return 'Give exactly one of respond, fail or delayMs.';
  if (args.respond !== undefined) {
    const r = args.respond as RespondSpec;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return 'respond must be an object: { status, headers, body, contentType }.';
    const status = r.status === undefined ? 200 : Number(r.status);
    if (!Number.isInteger(status) || status < 100 || status > 599) return 'respond.status must be an integer from 100 to 599.';
    const headers: Record<string, string> = {};
    if (r.headers !== undefined) {
      if (!r.headers || typeof r.headers !== 'object' || Array.isArray(r.headers)) return 'respond.headers must be an object of string values.';
      for (const [k, v] of Object.entries(r.headers as Record<string, unknown>)) {
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k) || typeof v !== 'string') return `Invalid response header "${k.slice(0, 40)}": names must be valid and values strings.`;
        headers[k] = v;
      }
    }
    let body = '';
    let jsonBody = false;
    if (r.body !== undefined && r.body !== null) {
      if (typeof r.body === 'string') body = r.body;
      else {
        try {
          body = JSON.stringify(r.body);
          jsonBody = true;
        } catch {
          return 'respond.body could not be turned into JSON.';
        }
      }
    }
    if (byteLength(body) > MAX_BODY_BYTES) return `respond.body is larger than ${MAX_BODY_BYTES / 1_000_000} MB.`;
    const contentType = r.contentType !== undefined ? String(r.contentType) : jsonBody ? 'application/json' : 'text/plain; charset=utf-8';
    return { kind: 'respond', status, headers, body, contentType };
  }
  if (args.fail !== undefined) {
    const reason = FAIL_REASONS[String(args.fail).toLowerCase().replace(/[\s_-]/g, '')];
    return reason ? { kind: 'fail', reason } : `fail must be one of: ${[...new Set(Object.values(FAIL_REASONS))].map((v) => v.toLowerCase()).join(', ')}.`;
  }
  const ms = Number(args.delayMs);
  if (!Number.isFinite(ms) || ms < 0 || ms > MAX_DELAY_MS) return `delayMs must be a number from 0 to ${MAX_DELAY_MS}.`;
  return { kind: 'delay', delayMs: Math.round(ms) };
}

/** Response header list for Fetch.fulfillRequest; adds content-type and, for cross-origin requests, the CORS header when missing. */
export function responseHeaders(a: Action, requestHeaders: Record<string, string> = {}): { name: string; value: string }[] {
  const out = { ...(a.headers ?? {}) };
  const has = (n: string) => Object.keys(out).some((k) => k.toLowerCase() === n);
  if (!has('content-type') && a.contentType) out['content-type'] = a.contentType;
  const origin = Object.entries(requestHeaders).find(([k]) => k.toLowerCase() === 'origin')?.[1];
  if (origin && !has('access-control-allow-origin')) {
    out['access-control-allow-origin'] = origin;
    out['access-control-allow-credentials'] = 'true';
  }
  return Object.entries(out).map(([name, value]) => ({ name, value }));
}

export const describeAction = (a: Action): string => (a.kind === 'respond' ? `respond ${a.status}` : a.kind === 'fail' ? `fail ${a.reason}` : `delay ${a.delayMs}ms`);

export function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export interface RuleLike {
  urlPattern: string;
  method?: string;
  expires: number;
}

/** First rule (in the order added) matching the request that has not expired. */
export function matchRule<T extends RuleLike & { matcher: RegExp }>(rules: T[], url: string, method: string, now: number): T | undefined {
  return rules.find((r) => r.expires > now && (!r.method || r.method === method.toUpperCase()) && r.matcher.test(url));
}

// Example line: m1 GET *<slash>api/cart -> respond 500 (expires in 9m)
export function ruleLine(id: string, r: RuleLike, action: Action, now: number): string {
  const left = Math.max(0, Math.round((r.expires - now) / 1000));
  const eta = left >= 90 ? `${Math.round(left / 60)}m` : `${left}s`;
  return `${id} ${r.method ?? 'ANY'} ${r.urlPattern.slice(0, 120)} -> ${describeAction(action)} (expires in ${eta})`;
}
