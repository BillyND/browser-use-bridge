// Pure input checks for browser_emulate (no chrome.* so unit tests can import it).

export const MAX_EXTRA_HEADERS = 20;

/** "lat,lng" -> numbers, or a message telling the agent how to fix the input. */
export function parseGeolocation(input: string): { latitude: number; longitude: number } | string {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(input);
  const fix = 'geolocation must be "latitude,longitude" (e.g. "21.0285,105.8542", latitude -90..90, longitude -180..180) or "none".';
  if (!m) return fix;
  const latitude = Number(m[1]);
  const longitude = Number(m[2]);
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return fix;
  return { latitude, longitude };
}

/** Header map validation: string names and values, at most MAX_EXTRA_HEADERS. Returns an error message or null. */
export function checkExtraHeaders(headers: unknown): string | null {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return 'extraHeaders must be an object of header name to string value ({} clears them).';
  const entries = Object.entries(headers as Record<string, unknown>);
  if (entries.length > MAX_EXTRA_HEADERS) return `extraHeaders accepts at most ${MAX_EXTRA_HEADERS} headers.`;
  for (const [name, value] of entries) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return `Invalid header name "${name.slice(0, 40)}".`;
    if (typeof value !== 'string') return `Header "${name}" must have a string value.`;
  }
  return null;
}

export function checkCpuThrottling(rate: unknown): string | null {
  return typeof rate === 'number' && Number.isFinite(rate) && rate >= 1 ? null : 'cpuThrottling must be a number >= 1 (1 turns throttling off, 4 = 4x slower).';
}

/** Media features that browser_emulate controls; the CDP call replaces the whole list, so keep them together. */
export const MEDIA_FEATURES = {
  colorScheme: 'prefers-color-scheme',
  reducedMotion: 'prefers-reduced-motion',
  forcedColors: 'forced-colors',
  contrast: 'prefers-contrast',
} as const;

export type MediaKey = keyof typeof MEDIA_FEATURES;

/** Merged `features` list for Emulation.setEmulatedMedia from the per-tab map; unset keys are sent empty so Chrome drops them. */
export function mediaFeatures(values: Partial<Record<MediaKey, string>>): { name: string; value: string }[] {
  return (Object.keys(MEDIA_FEATURES) as MediaKey[]).map((k) => ({ name: MEDIA_FEATURES[k], value: values[k] ?? '' }));
}
