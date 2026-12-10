// What the page logged and requested since the agent attached to it.

import { send, sessionOf } from '../cdp';
import { base64Bytes, consoleDetail, consoleLine, consoleTypeFilter, levelGroup, pageNewest, formatHeaders, formatTiming, isTextMime, networkLine, parseSeq, seqLabel, statusMatcher, type NetworkEntry } from '../devtools-format';
import { truncateWithHandle } from '../output/limit';
import { prepareTab, tabTag } from './tab';
import { tabTool, text, ToolError } from './types';

const LAST = 150;
const BODY_CHARS = 20_000;
const INCLUDES = ['headers', 'body', 'timing'];

/** Why a response body cannot be read, as advice to the agent; undefined when it should be readable. */
function noBodyReason(e: NetworkEntry): string | undefined {
  if (e.failed) return `The request failed (${e.failed}), so there is no response body.`;
  if (e.redirect) return 'This hop was a redirect; redirects have no body. Open the next request in the chain.';
  if (e.status === undefined || (e.endTs === undefined && !e.failed)) return 'The response is still loading. Call browser_wait_for with networkIdle:true, then retry.';
  if (e.status === 204 || e.status === 304 || e.method === 'HEAD') return `A ${e.status} / HEAD response has no body.`;
  return undefined;
}

async function responseBody(agent: string, tabId: number, e: NetworkEntry): Promise<string> {
  const why = noBodyReason(e);
  if (why) return why;
  try {
    const r = await send<{ body: string; base64Encoded: boolean }>(tabId, 'Network.getResponseBody', { requestId: e.id });
    if (r.base64Encoded || !isTextMime(e.mimeType)) {
      const bytes = r.base64Encoded ? base64Bytes(r.body) : r.body.length;
      return `binary, ${bytes} bytes, ${e.mimeType ?? 'unknown type'} (content not shown)`;
    }
    const cut = truncateWithHandle(agent, r.body, BODY_CHARS);
    return cut.text || '(empty body)';
  } catch (err) {
    const msg = (err as Error).message ?? '';
    if (/no resource|no data found|not found/i.test(msg)) {
      return 'Chrome no longer holds this body (it was evicted from the capture buffer, or cleared by a navigation). Repeat the request and read it right away.';
    }
    return `Could not read the body: ${msg.replace(/^Network\.getResponseBody: /, '')}`;
  }
}

async function networkDetail(args: Record<string, any>, agent: string, tabId: number): Promise<string> {
  const id = String(args.id);
  const seq = parseSeq(id);
  if (seq === undefined) throw new ToolError(`id must look like "r12" (from the list). Got "${id.slice(0, 30)}".`);
  const include: string[] = Array.isArray(args.include) && args.include.length ? args.include.map(String) : ['headers', 'timing'];
  const bad = include.find((i) => !INCLUDES.includes(i));
  if (bad) throw new ToolError(`include accepts ${INCLUDES.join(', ')}; got "${bad}".`);
  const s = sessionOf(tabId);
  const e = s && [...s.network.values()].find((n) => n.seq === seq);
  if (!e) {
    const oldest = s && [...s.network.values()][0]?.seq;
    throw new ToolError(
      seq <= (s?.netSeq ?? 0) && oldest !== undefined && seq < oldest
        ? `Request ${seqLabel(seq)} is no longer buffered (only the last 300 are kept).`
        : `No request ${seqLabel(seq)} in this tab. List requests with browser_network_requests first.`,
    );
  }
  const show = args.showSensitiveHeaders === true;
  const out = [`${networkLine(e)}`, `${e.mimeType ? `mime ${e.mimeType}` : 'mime unknown'}${e.encodedBytes !== undefined ? ` · ${e.encodedBytes} bytes on the wire` : ''}${e.initiator ? ` · initiator ${e.initiator}` : ''}`];
  if (include.includes('headers')) {
    out.push(`request headers:\n${formatHeaders(e.requestHeaders, show)}`, `response headers:\n${formatHeaders(e.responseHeaders, show)}`);
  }
  if (include.includes('timing')) out.push(`timing: ${formatTiming(e)}`);
  if (include.includes('body')) {
    let post = e.postData;
    if (post === undefined && e.hasPostData) post = await send<{ postData: string }>(tabId, 'Network.getRequestPostData', { requestId: e.id }).then((r) => r.postData, () => undefined);
    if (post !== undefined) out.push(`request body:\n${truncateWithHandle(agent, post, BODY_CHARS).text}`);
    out.push(`response body:\n${await responseBody(agent, tabId, e)}`);
  }
  return out.join('\n');
}

export const devtoolsLogTools = {
  browser_console_messages: tabTool(async (args, ctx) => {
    const tab = await prepareTab(ctx, 'Đọc console');
    const all = sessionOf(tab.id!)?.console ?? [];
    if (args.id !== undefined) {
      const seq = parseSeq(String(args.id), 'c');
      const e = seq === undefined ? undefined : all.find((c) => c.seq === seq);
      if (seq === undefined) throw new ToolError(`id must look like "c7" (from the list). Got "${String(args.id).slice(0, 30)}".`);
      if (!e) throw new ToolError(`No console message c${seq} in this tab (the last 300 are kept). List messages with browser_console_messages first.`);
      return text(`${tabTag(tab.id!)}:\n${consoleDetail(e)}`);
    }
    const allowed = consoleTypeFilter(args.types, args.onlyErrors);
    if (typeof allowed === 'string') throw new ToolError(allowed);
    const entries = all.filter((e) => !allowed || allowed.has(levelGroup(e.level)));
    if (!entries.length) {
      return text(
        all.length
          ? `${tabTag(tab.id!)}: no console message matches these filters (${all.length} captured).`
          : `${tabTag(tab.id!)}: no console messages captured yet (capturing starts when the agent first controls the tab).`,
      );
    }
    const limit = Math.max(1, Math.min(300, Math.floor(Number(args.limit ?? LAST)) || LAST));
    const offset = Math.max(0, Math.floor(Number(args.offset ?? 0)) || 0);
    const { page, hiddenOlder } = pageNewest(entries, limit, offset);
    if (!page.length) return text(`${tabTag(tab.id!)}: offset ${offset} is past the oldest of ${entries.length} matching messages.`);
    const lines = page.map((e) => consoleLine(e, args.stack === true));
    const more = hiddenOlder ? `\n… ${hiddenOlder} older message${hiddenOlder === 1 ? '' : 's'}: offset ${offset + page.length} shows the next page.` : '';
    return text(`${tabTag(tab.id!)}:\n${lines.join('\n')}${more}`);
  }),

  browser_network_requests: tabTool(async (args, ctx) => {
    const tab = await prepareTab(ctx, 'Đọc network');
    if (args.id !== undefined) return text(`${tabTag(tab.id!)}:\n${await networkDetail(args, ctx.agent, tab.id!)}`);
    const filter = args.filter ? String(args.filter) : '';
    const statusTest = statusMatcher(args.status);
    if (typeof statusTest === 'string') throw new ToolError(statusTest);
    const method = args.method ? String(args.method).toUpperCase() : '';
    const limit = Math.max(1, Math.min(300, Math.floor(Number(args.limit ?? LAST)) || LAST));
    const all = [...(sessionOf(tab.id!)?.network.values() ?? [])];
    const entries = all.filter((e) => (!filter || e.url.includes(filter)) && (!method || e.method === method) && statusTest(e));
    if (!entries.length) {
      return text(
        all.length
          ? `${tabTag(tab.id!)}: no captured request matches these filters (${all.length} captured).`
          : `${tabTag(tab.id!)}: no network requests captured yet (capturing starts when the agent first controls the tab).`,
      );
    }
    return text(`${tabTag(tab.id!)}:\n${entries.slice(-limit).map(networkLine).join('\n')}`);
  }),
};
