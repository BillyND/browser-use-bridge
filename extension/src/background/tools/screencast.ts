// browser_screencast: record a short clip of one tab as a GIF saved to Downloads.
//
// Frames come from CDP's Page.startScreencast (JPEG, already downscaled), are decoded and quantized in
// the service worker (createImageBitmap + OffscreenCanvas + gifenc) and written to the GIF as they
// arrive, so only the encoded bytes are kept. Nothing is returned inline: the result is a file path.
//
// Recordings are NOT masked: unlike screenshots, the page cannot be masked for the length of a clip
// (a mask is a one-shot snapshot of the elements at that moment). The tool says so on every result.

import { applyPalette, GIFEncoder, quantize, type Encoder, type Palette } from 'gifenc';
import { onEvent, onSessionEnd, pinSession, send } from '../cdp';
import { downloadFileName } from './download-file-name';
import { downloadUrl } from './downloads';
import { pageHeader, prepareTab, tabTag } from './tab';
import { frameDelayMs, keepFrame, MAX_BYTES, planRecording, sizeText, type Plan } from './screencast-limits';
import { tabTool, text, ToolError } from './types';

const PIN = 'screencast';
const UNMASKED = 'Recordings are not masked: they can show text typed into fields. They are saved only to the Downloads folder; no image is returned to you.';
const MAX_BACKLOG = 4;

interface Held {
  index: Uint8Array;
  palette: Palette;
  ts: number;
}

interface Recording {
  tabId: number;
  plan: Plan;
  filename: string;
  startedAt: number;
  enc: Encoder;
  width?: number;
  height?: number;
  held?: Held;
  frames: number;
  lastKeptTs?: number;
  /** Frames queued for encoding; new ones are dropped when the encoder falls behind. */
  backlog: number;
  chain: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  finishing?: Promise<string>;
}

const recordings = new Map<number, Recording>();
/** Recordings that are being saved right now (the clip is out of `recordings` but its outcome is not known yet). */
const saving = new Map<number, Promise<string>>();
/** What happened to a recording that ended by itself, told once to the next stop/status call. */
const outcomes = new Map<number, string>();

const b64 = (bytes: Uint8Array) => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

/** Writes the frame that was waiting for its successor. */
function flushHeld(rec: Recording, delay: number) {
  const h = rec.held;
  if (!h || !rec.width || !rec.height) return;
  rec.enc.writeFrame(h.index, rec.width, rec.height, { palette: h.palette, delay, repeat: 0 });
  rec.held = undefined;
}

async function encodeFrame(rec: Recording, data: string, ts: number) {
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/jpeg' }));
  try {
    rec.width ??= bitmap.width;
    rec.height ??= bitmap.height;
    const canvas = new OffscreenCanvas(rec.width, rec.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.drawImage(bitmap, 0, 0, rec.width, rec.height);
    const rgba = ctx.getImageData(0, 0, rec.width, rec.height).data;
    const palette = quantize(rgba, 256, { format: 'rgb565' });
    const index = applyPalette(rgba, palette, 'rgb565');
    if (rec.held) flushHeld(rec, frameDelayMs(rec.held.ts, ts));
    rec.held = { index, palette, ts };
    rec.frames++;
  } finally {
    bitmap.close();
  }
}

function onFrame(rec: Recording, params: any) {
  // Always acknowledge: Chrome sends no further frame until it is.
  void send(rec.tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
  const ts: number = params.metadata?.timestamp ?? Date.now() / 1000;
  if (rec.finishing) return;
  if (Date.now() - rec.startedAt >= rec.plan.maxSeconds * 1000) {
    void finish(rec, `reached its ${rec.plan.maxSeconds} s limit`);
    return;
  }
  if (rec.frames + rec.backlog >= rec.plan.maxFrames) {
    void finish(rec, 'reached its frame limit');
    return;
  }
  if (!keepFrame(rec.lastKeptTs, ts, rec.plan.minGapMs) || rec.backlog >= MAX_BACKLOG) return;
  rec.lastKeptTs = ts;
  rec.backlog++;
  rec.chain = rec.chain
    .then(async () => {
      await encodeFrame(rec, params.data, ts);
      if (rec.enc.bytesView().length > MAX_BYTES) void finish(rec, `reached the ${sizeText(MAX_BYTES)} size limit`);
    })
    .catch(() => {})
    .finally(() => {
      rec.backlog--;
    });
}

/** Stops capturing and saves the GIF. Safe to call twice (the second call gets the first one's answer). */
function finish(rec: Recording, why: string): Promise<string> {
  rec.finishing ??= (async () => {
    clearTimeout(rec.timer);
    recordings.delete(rec.tabId);
    pinSession(rec.tabId, false, PIN);
    await send(rec.tabId, 'Page.stopScreencast').catch(() => {});
    await rec.chain;
    if (!rec.frames) {
      return `Recording ${why}, but no frame was captured: Chrome paints no frames for a tab that is hidden behind another tab or that does not change. Make the tab visible (browser_tabs select, then bring it to the front yourself or ask the user) and record again.`;
    }
    flushHeld(rec, Math.max(300, Math.min(1000, Date.now() - rec.startedAt)));
    rec.enc.finish();
    const bytes = rec.enc.bytes();
    const seconds = ((Date.now() - rec.startedAt) / 1000).toFixed(1);
    const saved = await downloadUrl(`data:image/gif;base64,${b64(bytes)}`, rec.filename);
    return `Recording ${why}. ${saved} ${seconds} s, ${rec.frames} frames, ${rec.width}x${rec.height}, ${sizeText(bytes.length)}.`;
  })().catch((e) => `Recording ${why}, but saving failed: ${(e as Error).message}`);
  const result = rec.finishing;
  saving.set(rec.tabId, result);
  void result.then((r) => {
    outcomes.set(rec.tabId, r);
    if (saving.get(rec.tabId) === result) saving.delete(rec.tabId);
  });
  return result;
}

let installed = false;
function install() {
  if (installed) return;
  installed = true;
  onEvent((tabId, method, params) => {
    if (method !== 'Page.screencastFrame') return;
    const rec = recordings.get(tabId);
    if (rec) onFrame(rec, params);
    else void send(tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
  });
  // The session ended (Stop, browser_done, tab closed, Chrome dropped the debugger): the clip is discarded, not saved.
  onSessionEnd((tabId) => {
    const rec = recordings.get(tabId);
    if (!rec) return;
    clearTimeout(rec.timer);
    recordings.delete(tabId);
    rec.finishing = Promise.resolve('discarded');
    outcomes.set(tabId, `The recording was discarded because the tab's debugger session ended (tab closed, Stop, browser_done or Chrome detached it) after ${rec.frames} frames. Nothing was saved.`);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    const rec = recordings.get(tabId);
    if (rec) clearTimeout(rec.timer);
    recordings.delete(tabId);
  });
}
install();

export const screencastTools = {
  browser_screencast: tabTool(async (args, ctx) => {
    const tab = await prepareTab(ctx, 'Quay màn hình');
    const tabId = tab.id!;
    const action = String(args.action ?? 'status');
    const rec = recordings.get(tabId);

    if (action === 'start') {
      if (rec) throw new ToolError('A recording is already running on this tab. Call browser_screencast with action "stop" first.');
      const plan = planRecording(args);
      if (typeof plan === 'string') throw new ToolError(plan);
      outcomes.delete(tabId);
      saving.delete(tabId);
      const next: Recording = {
        tabId,
        plan,
        filename: downloadFileName(args.filename, 'recording', '.gif'),
        startedAt: Date.now(),
        enc: GIFEncoder(),
        frames: 0,
        backlog: 0,
        chain: Promise.resolve(),
      };
      recordings.set(tabId, next);
      pinSession(tabId, true, PIN);
      next.timer = setTimeout(() => void finish(next, `reached its ${plan.maxSeconds} s limit`), plan.maxSeconds * 1000 + 500);
      try {
        await send(tabId, 'Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: plan.maxWidth, maxHeight: plan.maxWidth * 2, everyNthFrame: 1 });
      } catch (e) {
        clearTimeout(next.timer);
        recordings.delete(tabId);
        pinSession(tabId, false, PIN);
        throw new ToolError(`Could not start recording: ${(e as Error).message}`);
      }
      return text(`${tabTag(tabId)}: recording started (up to ${plan.maxSeconds} s, ${plan.maxFps} fps, ${plan.maxWidth}px wide) as ${next.filename}. Do your steps, then call browser_screencast with action "stop". ${UNMASKED}`);
    }

    if (action === 'status') {
      if (rec) return text(`${tabTag(tabId)}: recording for ${((Date.now() - rec.startedAt) / 1000).toFixed(0)} s, ${rec.frames} frames so far (limit ${rec.plan.maxSeconds} s). ${UNMASKED}`);
      const done = saving.has(tabId) ? await saving.get(tabId) : outcomes.get(tabId);
      return text(`${tabTag(tabId)}: ${done ?? 'no recording on this tab.'}`);
    }

    if (action === 'stop') {
      if (!rec) {
        // A clip that just ended by itself may still be saving.
        const done = saving.has(tabId) ? await saving.get(tabId) : outcomes.get(tabId);
        if (!done) throw new ToolError('No recording is running on this tab. Start one with browser_screencast action "start".');
        outcomes.delete(tabId);
        return text(`${await pageHeader(tab)}\n${done}`);
      }
      const result = await finish(rec, 'stopped');
      outcomes.delete(tabId);
      return text(`${await pageHeader(tab)}\n${result}\n${UNMASKED}`);
    }
    throw new ToolError('action must be start, stop or status.');
  }),
};
