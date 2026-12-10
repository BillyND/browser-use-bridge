// browser_css_styles: the computed style, box and matching CSS rules of the element behind a snapshot ref.
//
// Refs live in the content script, not in CDP, so the element is found two ways: hit-test the ref's
// point (DOM.getNodeForLocation) and confirm the node's box equals the ref's box; when that fails
// (covered, zero-size) tag the element for a moment and search for the tag. CDP's DOM and CSS
// domains stay enabled only for the duration of one call.

import { onEvent, send } from '../cdp';
import { computedLines, describeElement, INHERITED, quadBox, ruleLines, sameBox, sourceLabel, type CssProp, type RuleView } from '../css-format';
import { frameCall, parseRef, readyFrames } from '../frames';
import { truncateWithHandle } from '../output/limit';
import { elementBox, locate, type Target } from './locate';
import { evaluate } from './page-data';
import { pageHeader, prepareTab } from './tab';
import { tabTool, text, ToolError } from './types';

const MAX_RULES = 40;
const OUTPUT_CHARS = 6000;

const push = async (tabId: number, backendNodeId: number): Promise<number | undefined> => {
  const r = await send<{ nodeIds: number[] }>(tabId, 'DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [backendNodeId] });
  return r.nodeIds?.[0] || undefined;
};

/** Approach A: the node under the ref's point, accepted only when its box is the ref's box. */
async function byHitTest(tabId: number, target: Target): Promise<number | undefined> {
  try {
    const hit = await send<{ backendNodeId: number }>(tabId, 'DOM.getNodeForLocation', { x: target.x, y: target.y, includeUserAgentShadowDOM: false });
    const model = await send<{ model: { border: number[] } }>(tabId, 'DOM.getBoxModel', { backendNodeId: hit.backendNodeId });
    return sameBox(quadBox(model.model.border), elementBox(target)) ? await push(tabId, hit.backendNodeId) : undefined;
  } catch {
    return undefined;
  }
}

/** Approach B: tag the element in the page, find the tag through CDP, remove it. */
async function byTag(tabId: number, ref: string): Promise<number | undefined> {
  const { frameId, local } = parseRef(ref);
  const nonce = crypto.randomUUID();
  await frameCall(tabId, frameId, { cmd: 'mark-for-eval', ref: local, nonce });
  let nodeId: number | undefined;
  try {
    const search = await send<{ searchId: string; resultCount: number }>(tabId, 'DOM.performSearch', { query: `[data-cma-eval="${nonce}"]` });
    try {
      if (search.resultCount > 0) {
        const found = await send<{ nodeIds: number[] }>(tabId, 'DOM.getSearchResults', { searchId: search.searchId, fromIndex: 0, toIndex: 1 });
        nodeId = found.nodeIds?.[0] || undefined;
      }
    } finally {
      await send(tabId, 'DOM.discardSearchResults', { searchId: search.searchId }).catch(() => {});
    }
  } finally {
    // Remove the tag whether or not it was found (a no-op evaluate marks and unmarks the element).
    if (nodeId) await send(tabId, 'DOM.removeAttribute', { nodeId, name: 'data-cma-eval' }).catch(() => {});
    else await evaluate(tabId, 'null', ref).catch(() => {});
  }
  return nodeId;
}

async function nodeForRef(tabId: number, ref: string, target: Target): Promise<number> {
  const viaPoint = await byHitTest(tabId, target);
  if (viaPoint) return viaPoint;
  const viaTag = await byTag(tabId, ref).catch(() => undefined);
  if (viaTag) return viaTag;
  throw new ToolError(
    parseRef(ref).frameId !== 0
      ? `Element ${ref} is not reachable: it may sit inside a cross-origin iframe (out-of-process iframes are not supported by browser_css_styles) or a closed shadow root.`
      : `Element ${ref} could not be matched to the DOM (closed shadow root, or the page changed). Take a new browser_snapshot and try again.`,
  );
}

const toProps = (style: any): CssProp[] =>
  (style?.cssProperties ?? []).filter((p: any) => !p.implicit).map((p: any) => ({ name: p.name, value: p.value, important: p.important, disabled: p.disabled, parsedOk: p.parsedOk }));

export const cssTools = {
  browser_css_styles: tabTool(async (args, ctx) => {
    const tab = await prepareTab(ctx, 'Đọc CSS');
    const tabId = tab.id!;
    if (!args.ref) throw new ToolError('ref is required: take a browser_snapshot and pass the ref of the element.');
    const ref = String(args.ref);
    const wanted = Array.isArray(args.properties) ? args.properties.map(String) : undefined;
    const target = await locate(tabId, ref, true);
    await readyFrames(tabId);

    const sheets = new Map<string, any>();
    const stopListening = onEvent((id, method, params) => {
      if (id === tabId && method === 'CSS.styleSheetAdded') sheets.set(params.header.styleSheetId, params.header);
    });
    try {
      await send(tabId, 'DOM.enable');
      await send(tabId, 'CSS.enable');
      await send(tabId, 'DOM.getDocument', { depth: 0 });
      const nodeId = await nodeForRef(tabId, ref, target);
      const [{ computedStyle }, matched, { node }] = await Promise.all([
        send<{ computedStyle: { name: string; value: string }[] }>(tabId, 'CSS.getComputedStyleForNode', { nodeId }),
        args.rules === false ? Promise.resolve(undefined) : send<any>(tabId, 'CSS.getMatchedStylesForNode', { nodeId }),
        send<{ node: { localName: string; attributes?: string[] } }>(tabId, 'DOM.describeNode', { nodeId }),
      ]);

      const box = elementBox(target);
      const out = [
        await pageHeader(tab),
        `Element ${ref}: ${describeElement(node.localName, node.attributes)}  box ${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)} (viewport px)`,
        `Computed${wanted?.length ? '' : ' (non-default)'}:`,
        ...computedLines(computedStyle, wanted).map((l) => `  ${l}`),
      ];

      if (matched) {
        const sourceOf = (rule: any): string => {
          if (rule.origin === 'user-agent') return '(user-agent)';
          const header = sheets.get(rule.styleSheetId);
          return sourceLabel(header, rule.selectorList?.range?.startLine ?? rule.style?.range?.startLine);
        };
        const views: RuleView[] = [];
        for (const m of matched.matchedCSSRules ?? []) {
          const rule = m.rule;
          const picked: string[] = (m.matchingSelectors ?? []).map((i: number) => rule.selectorList?.selectors?.[i]?.text).filter(Boolean);
          views.push({
            selector: (picked.length ? picked : [rule.selectorList?.text ?? '?']).join(', '),
            source: sourceOf(rule),
            origin: rule.origin === 'user-agent' ? 'user-agent' : 'regular',
            props: toProps(rule.style),
          });
        }
        if (matched.attributesStyle?.cssProperties?.length) views.unshift({ selector: 'presentational attributes', source: '(html attributes)', origin: 'other', props: toProps(matched.attributesStyle) });
        if (matched.inlineStyle?.cssProperties?.length) views.push({ selector: 'element.style', source: '(inline style attribute)', origin: 'inline', props: toProps(matched.inlineStyle) });
        const lines = ruleLines(views.filter((v) => v.props.length));
        out.push(`Matched rules (highest priority first, ${lines.length}):`);
        out.push(...lines.slice(0, MAX_RULES).map((l) => `  ${l}`));
        if (lines.length > MAX_RULES) out.push(`  … ${lines.length - MAX_RULES} more rules`);

        if (args.inherited === true) {
          const inherited: string[] = [];
          for (const level of matched.inherited ?? []) {
            const parentViews: RuleView[] = (level.matchedCSSRules ?? []).map((m: any) => ({
              selector: (m.matchingSelectors ?? []).map((i: number) => m.rule.selectorList?.selectors?.[i]?.text).filter(Boolean).join(', ') || (m.rule.selectorList?.text ?? '?'),
              source: sourceOf(m.rule),
              origin: 'regular' as const,
              props: toProps(m.rule.style).filter((p) => INHERITED.has(p.name)),
            }));
            if (level.inlineStyle?.cssProperties?.length) parentViews.push({ selector: 'element.style', source: '(inline style attribute)', origin: 'inline', props: toProps(level.inlineStyle).filter((p) => INHERITED.has(p.name)) });
            inherited.push(...ruleLines(parentViews.filter((v) => v.props.length)));
          }
          out.push(`Inherited from ancestors (inheritable properties only, nearest ancestor first, ${inherited.length}):`);
          out.push(...inherited.slice(0, MAX_RULES).map((l) => `  ${l}`));
          if (inherited.length > MAX_RULES) out.push(`  … ${inherited.length - MAX_RULES} more rules`);
        }
      }
      return text(truncateWithHandle(ctx.agent, out.join('\n'), OUTPUT_CHARS).text);
    } finally {
      stopListening();
      // Leave nothing enabled: both domains add overhead and events while on.
      await send(tabId, 'CSS.disable').catch(() => {});
      await send(tabId, 'DOM.disable').catch(() => {});
    }
  }),
};
