// The trusted "Profile: <label>" line in front of a result when the user named this Chrome profile.

import { describe, expect, it } from 'vitest';
import { withProfileLine } from '../extension/src/background/profile-line';
import type { ToolContent } from '../shared/protocol';

const text = (t: string): ToolContent => ({ type: 'text', text: t });
const image: ToolContent = { type: 'image', data: 'AAAA', mimeType: 'image/png' };

describe('withProfileLine', () => {
  it('leaves results alone for the default profile, byte for byte', () => {
    const content = [text('hello')];
    expect(withProfileLine('default', content)).toBe(content);
  });

  it('adds a separate first text part for a named profile and keeps the rest intact', () => {
    const content = [text('<untrusted_page_content>\nx\n</untrusted_page_content>'), image];
    const out = withProfileLine('work', content);
    expect(out[0]).toEqual({ type: 'text', text: 'Profile: work' });
    expect(out.slice(1)).toEqual(content);
    expect(content).toHaveLength(2); // the original is not modified
  });

  it('works for an image-only result', () => {
    const out = withProfileLine('work', [image]);
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual(image);
  });

  it('does not touch errors', () => {
    const content = [text('Chrome is not connected')];
    expect(withProfileLine('work', content, true)).toBe(content);
  });
});
