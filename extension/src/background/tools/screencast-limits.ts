// Pure limits and arithmetic for browser_screencast (no chrome.* so unit tests can import it).

export const DEFAULTS = { maxSeconds: 30, maxFps: 5, maxWidth: 800 };
export const LIMITS = { maxSeconds: 60, maxFps: 8, minWidth: 200, maxWidth: 1600 };
/** The whole GIF is saved through a data: URL, so it stays well below what Chrome handles. */
export const MAX_BYTES = 15 * 1024 * 1024;
/** Longest a single frame is held on screen: a still page produces no frames, but a GIF should not pause for minutes. */
export const MAX_FRAME_MS = 3000;
export const MIN_FRAME_MS = 40;

export interface Plan {
  maxSeconds: number;
  maxFps: number;
  maxWidth: number;
  /** Frame budget implied by the duration and rate. */
  maxFrames: number;
  /** Frames closer together than this are dropped. */
  minGapMs: number;
}

/** Validated plan from the agent's arguments, or an error message. */
export function planRecording(args: { maxSeconds?: unknown; maxFps?: unknown; maxWidth?: unknown }): Plan | string {
  const num = (v: unknown, fallback: number, min: number, max: number, name: string): number | string => {
    if (v === undefined) return fallback;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : `${name} must be a number from ${min} to ${max}.`;
  };
  const maxSeconds = num(args.maxSeconds, DEFAULTS.maxSeconds, 1, LIMITS.maxSeconds, 'maxSeconds');
  const maxFps = num(args.maxFps, DEFAULTS.maxFps, 1, LIMITS.maxFps, 'maxFps');
  const maxWidth = num(args.maxWidth, DEFAULTS.maxWidth, LIMITS.minWidth, LIMITS.maxWidth, 'maxWidth');
  for (const v of [maxSeconds, maxFps, maxWidth]) if (typeof v === 'string') return v;
  const s = maxSeconds as number;
  const f = maxFps as number;
  return { maxSeconds: s, maxFps: f, maxWidth: Math.round(maxWidth as number), maxFrames: Math.ceil(s * f), minGapMs: Math.floor(1000 / f) };
}

/** Delay of a frame that stays until the next one arrives (CDP timestamps are seconds). */
export const frameDelayMs = (fromTs: number, toTs: number) => Math.round(Math.min(MAX_FRAME_MS, Math.max(MIN_FRAME_MS, (toTs - fromTs) * 1000)));

/** Should a frame arriving at `ts` (seconds) be kept, given the last kept one? */
export const keepFrame = (lastTs: number | undefined, ts: number, minGapMs: number) => lastTs === undefined || (ts - lastTs) * 1000 >= minGapMs - 1;

export const sizeText = (bytes: number) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
