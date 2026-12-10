import { describe, expect, it } from 'vitest';
import { parseLabelStrict, suggestLabelFromEmail } from '../shared/profile-label';

describe('suggestLabelFromEmail', () => {
  it('joins the local part and the company', () => {
    expect(suggestLabelFromEmail('namnq@tigren.com')).toBe('namnq-tigren');
    expect(suggestLabelFromEmail('Nam.NQ@Tigren.co.uk')).toBe('namnq-tigren');
  });
  it('uses only the local part for personal mail providers', () => {
    expect(suggestLabelFromEmail('me.dev@gmail.com')).toBe('medev');
  });
  it('returns undefined when nothing usable is left', () => {
    for (const bad of ['', '   ', '@', '@@gmail.com', undefined, 42]) expect(suggestLabelFromEmail(bad)).toBeUndefined();
  });
  it('always produces a label the bridge accepts', () => {
    const label = suggestLabelFromEmail('a-very-long-person-name.surname@a-very-long-company.example.com');
    expect(label && parseLabelStrict(label)).toBe(label);
    expect(label!.length).toBeLessThanOrEqual(24);
  });
});
