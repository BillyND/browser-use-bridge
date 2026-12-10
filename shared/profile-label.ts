// The profile label: a short name the user gives each Chrome profile ("work", "personal") so several profiles can
// use Helmsman at once and each MCP entry can be bound to exactly one of them. Pure: no browser or Node APIs.

export const DEFAULT_LABEL = 'default';
export const MAX_LABEL_LENGTH = 24;

/** Lowercase letters, digits and dashes; anything else is dropped. Empty input means the default label. */
export function normalizeLabel(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : '';
  const label = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_LABEL_LENGTH)
    .replace(/-+$/g, '');
  return label || DEFAULT_LABEL;
}

/**
 * The label exactly as given, or undefined when it is not a valid label already. For input that must not be
 * silently repaired (the MCP server's HELMSMAN_TARGET, anything arriving over the network): a typo must never
 * turn into another profile.
 */
export function parseLabelStrict(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined;
  return /^[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/.test(raw) ? raw : undefined;
}

export const isDefaultLabel = (label: string): boolean => label === DEFAULT_LABEL;

/** An opaque per-install id: the same label from the same instance is a reload, from another instance a clash. */
export const parseInstance = (raw: unknown): string | undefined =>
  typeof raw === 'string' && /^[a-z0-9]{6,32}$/.test(raw) ? raw : undefined;

/** Mail providers whose domain says nothing about who the person works for; only their local part is used. */
const PERSONAL_MAIL = new Set(['gmail', 'googlemail', 'outlook', 'hotmail', 'live', 'yahoo', 'icloud', 'me', 'proton', 'protonmail']);

/**
 * A label suggested from a Google account email: "namnq@tigren.com" gives "namnq-tigren", "me@gmail.com" gives "me".
 * Undefined when the email gives nothing usable, so the caller keeps the current label.
 */
export function suggestLabelFromEmail(email: unknown): string | undefined {
  if (typeof email !== 'string') return undefined;
  const [local = '', host = ''] = email.trim().toLowerCase().split('@');
  const company = host.split('.')[0] ?? '';
  const parts = [local, PERSONAL_MAIL.has(company) ? '' : company].map((p) => p.replace(/[^a-z0-9]+/g, ''));
  const label = normalizeLabel(parts.filter(Boolean).join('-'));
  return label === DEFAULT_LABEL ? undefined : label;
}
