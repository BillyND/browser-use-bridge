// Pure formatting for browser_css_styles: computed-style filtering, matched-rule ordering and
// overridden-declaration marking. No chrome.* so unit tests can import it.

export interface CssProp {
  name: string;
  value: string;
  important?: boolean;
  /** Commented out or unparsable declarations are not applied. */
  disabled?: boolean;
  parsedOk?: boolean;
}

export interface RuleView {
  /** "button.primary", "element.style", ... */
  selector: string;
  /** "app.css:12" or a label such as "(user-agent)". */
  source: string;
  origin: 'inline' | 'regular' | 'user-agent' | 'other';
  props: CssProp[];
}

/** Properties shown by default, in this order. Sides of margin/padding collapse to one line. */
export const DEFAULT_PROPERTIES = [
  'display', 'position', 'z-index', 'width', 'height', 'box-sizing', 'margin', 'padding',
  'border-top-width', 'border-top-style', 'border-top-color', 'border-top-left-radius',
  'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'text-align',
  'overflow-x', 'overflow-y', 'opacity', 'visibility', 'cursor',
  'flex-direction', 'flex-grow', 'justify-content', 'align-items', 'grid-template-columns',
];

/** Values that mean "nothing special"; the curated list skips them to save tokens. */
const INITIAL: Record<string, string> = {
  position: 'static', 'z-index': 'auto', opacity: '1', visibility: 'visible', 'overflow-x': 'visible', 'overflow-y': 'visible',
  'border-top-width': '0px', 'border-top-style': 'none', 'border-top-left-radius': '0px', 'flex-direction': 'row', 'flex-grow': '0',
  'justify-content': 'normal', 'align-items': 'normal', 'grid-template-columns': 'none', cursor: 'auto', 'box-sizing': 'content-box',
  'font-weight': '400', 'text-align': 'start', 'background-color': 'rgba(0, 0, 0, 0)', 'border-top-color': '',
};

const SIDES = ['top', 'right', 'bottom', 'left'];

function sides(map: Map<string, string>, prefix: 'margin' | 'padding'): string | undefined {
  const v = SIDES.map((s) => map.get(`${prefix}-${s}`));
  if (v.some((x) => x === undefined)) return undefined;
  if (v.every((x) => x === '0px')) return undefined;
  return v.every((x) => x === v[0]) ? v[0] : v.join(' ');
}

/**
 * Computed style lines "name: value". With no `wanted` list: the curated set minus initial values.
 * With one: exactly those properties (margin / padding accepted as shorthand), unknown ones reported as "(not a CSS property)".
 */
export function computedLines(computed: { name: string; value: string }[], wanted?: string[]): string[] {
  const map = new Map(computed.map((c) => [c.name, c.value]));
  const names = wanted?.length ? wanted.map((w) => w.trim().toLowerCase()) : DEFAULT_PROPERTIES;
  const out: string[] = [];
  for (const name of names) {
    if (name === 'margin' || name === 'padding') {
      const v = wanted?.length ? SIDES.map((s) => map.get(`${name}-${s}`)).join(' ') : sides(map, name);
      if (v) out.push(`${name}: ${v}`);
      continue;
    }
    const value = map.get(name);
    if (value === undefined) {
      if (wanted?.length) out.push(`${name}: (not a CSS property)`);
      continue;
    }
    if (!wanted?.length && name in INITIAL && value === INITIAL[name]) continue;
    // Border colour only matters when there is a visible border.
    if (!wanted?.length && name === 'border-top-color' && (map.get('border-top-style') === 'none' || map.get('border-top-width') === '0px')) continue;
    out.push(`${name}: ${value}`);
  }
  return out;
}

/**
 * Marks declarations that lose the cascade. `rules` come in cascade order, lowest priority first,
 * with the inline style last. A declaration is overridden when a later rule sets the same property
 * (and is !important or the earlier one is not). Shorthand/longhand interplay is not modelled.
 */
export function markOverridden(rules: RuleView[]): Set<CssProp> {
  const overridden = new Set<CssProp>();
  const winner = new Map<string, CssProp>();
  for (let i = rules.length - 1; i >= 0; i--) {
    for (const p of rules[i].props) {
      if (p.disabled || p.parsedOk === false) continue;
      const w = winner.get(p.name);
      if (!w) winner.set(p.name, p);
      else if (p.important && !w.important) {
        overridden.add(w);
        winner.set(p.name, p);
      } else overridden.add(p);
    }
  }
  return overridden;
}

/** `selector  source  { prop: value; prop2: value (overridden); }` (highest priority first). */
export function ruleLines(rules: RuleView[]): string[] {
  const overridden = markOverridden(rules);
  return [...rules].reverse().map((r) => {
    const decls = r.props
      .filter((p) => !p.disabled && p.parsedOk !== false)
      .map((p) => `${p.name}: ${p.value}${p.important ? ' !important' : ''}${overridden.has(p) ? ' (overridden)' : ''};`);
    return `${r.selector}  ${r.source}  { ${decls.join(' ')} }`;
  });
}

/** "button#go.primary.large" from a CDP node's localName and flat attribute list. */
export function describeElement(localName: string, attributes: string[] = []): string {
  const attr = (n: string) => {
    const i = attributes.findIndex((a, idx) => idx % 2 === 0 && a === n);
    return i >= 0 ? attributes[i + 1] : undefined;
  };
  const id = attr('id');
  const cls = attr('class')?.split(/\s+/).filter(Boolean).slice(0, 4);
  return `${localName}${id ? `#${id}` : ''}${cls?.length ? `.${cls.join('.')}` : ''}`;
}

/** "file.css:12" from a stylesheet header and a 0-based line within it. */
export function sourceLabel(header: { sourceURL?: string; isInline?: boolean; startLine?: number } | undefined, line: number | undefined): string {
  const url = header?.sourceURL ?? '';
  const name = (url.split('?')[0].split('/').pop() || url || '<style>').slice(0, 80);
  if (line === undefined) return name;
  const absolute = line + (header?.isInline ? (header.startLine ?? 0) : 0) + 1;
  return `${name}:${absolute}${header?.isInline ? ' (<style>)' : ''}`;
}

/** Do two boxes agree within `tolerance` px? Used to confirm a hit-tested node is the element behind a ref. */
export function sameBox(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }, tolerance = 3): boolean {
  return Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance && Math.abs(a.width - b.width) <= tolerance && Math.abs(a.height - b.height) <= tolerance;
}

/** x,y,width,height of a CDP quad (8 numbers). */
export function quadBox(q: number[]): { x: number; y: number; width: number; height: number } {
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** Properties that inherit, the only ones worth showing from ancestor rules. */
export const INHERITED = new Set([
  'color', 'cursor', 'direction', 'font', 'font-family', 'font-size', 'font-style', 'font-weight', 'font-variant', 'letter-spacing', 'line-height',
  'list-style', 'text-align', 'text-indent', 'text-transform', 'visibility', 'white-space', 'word-spacing', 'word-break', 'quotes',
]);
