import { describe, expect, it } from 'vitest';
import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { DEFAULTS, frameDelayMs, keepFrame, LIMITS, MAX_FRAME_MS, planRecording, sizeText } from '../extension/src/background/tools/screencast-limits';

describe('screencast limits', () => {
  it('uses the defaults and derives the frame budget', () => {
    expect(planRecording({})).toEqual({ maxSeconds: 30, maxFps: 5, maxWidth: 800, maxFrames: 150, minGapMs: 200 });
    expect(planRecording({ maxSeconds: 10, maxFps: 8, maxWidth: 400 })).toMatchObject({ maxFrames: 80, minGapMs: 125, maxWidth: 400 });
  });

  it('rejects values above the caps instead of silently clamping', () => {
    expect(planRecording({ maxSeconds: LIMITS.maxSeconds + 1 })).toContain('maxSeconds');
    expect(planRecording({ maxSeconds: 0 })).toContain('maxSeconds');
    expect(planRecording({ maxFps: 9 })).toContain('maxFps');
    expect(planRecording({ maxWidth: 100 })).toContain('maxWidth');
    expect(planRecording({ maxWidth: 5000 })).toContain('maxWidth');
    expect(planRecording({ maxSeconds: 'x' })).toContain('maxSeconds');
    expect(DEFAULTS.maxSeconds).toBeLessThanOrEqual(LIMITS.maxSeconds);
  });

  it('keeps frames at most maxFps apart and bounds frame delays', () => {
    expect(keepFrame(undefined, 10, 200)).toBe(true);
    expect(keepFrame(10, 10.1, 200)).toBe(false);
    expect(keepFrame(10, 10.2, 200)).toBe(true);
    expect(frameDelayMs(1, 1.25)).toBe(250);
    expect(frameDelayMs(1, 1.001)).toBe(40);
    expect(frameDelayMs(1, 100)).toBe(MAX_FRAME_MS);
    expect(sizeText(2048)).toBe('2 KB');
    expect(sizeText(3 * 1048576)).toBe('3.0 MB');
  });
});

describe('gifenc in the service worker pipeline', () => {
  it('encodes RGBA frames into a valid animated GIF', () => {
    const w = 16;
    const h = 8;
    const frame = (r: number, g: number, b: number) => {
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < rgba.length; i += 4) rgba.set([r, g, b, 255], i);
      return rgba;
    };
    const enc = GIFEncoder();
    for (const [r, g, b] of [[255, 0, 0], [0, 255, 0], [0, 0, 255]]) {
      const rgba = frame(r, g, b);
      const palette = quantize(rgba, 256, { format: 'rgb565' });
      enc.writeFrame(applyPalette(rgba, palette, 'rgb565'), w, h, { palette, delay: 200, repeat: 0 });
    }
    enc.finish();
    const bytes = enc.bytes();
    expect(Buffer.from(bytes.subarray(0, 6)).toString('latin1')).toBe('GIF89a');
    expect(bytes[6] | (bytes[7] << 8)).toBe(w);
    expect(bytes[8] | (bytes[9] << 8)).toBe(h);
    expect(bytes[bytes.length - 1]).toBe(0x3b);
    // Three image descriptors (0x2c) for three frames.
    expect(bytes.filter((b) => b === 0x2c).length).toBeGreaterThanOrEqual(3);
  });
});
