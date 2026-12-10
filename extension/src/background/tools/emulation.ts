// browser_emulate: device size, user agent, colour scheme and other media features, timezone, CPU, geolocation, headers and network conditions of one tab.

import { pinSession, send } from '../cdp';
import { pageHeader, prepareTab } from './tab';
import { tabTool, text, ToolError } from './types';
import { checkCpuThrottling, checkExtraHeaders, mediaFeatures, parseGeolocation, type MediaKey } from './emulation-params';

interface Device {
  width: number;
  height: number;
  deviceScaleFactor: number;
  mobile: boolean;
  userAgent?: string;
}

const DEVICES: Record<string, Device> = {
  iphone: {
    width: 390, height: 844, deviceScaleFactor: 3, mobile: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  },
  android: {
    width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36',
  },
  ipad: {
    width: 820, height: 1180, deviceScaleFactor: 2, mobile: true,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  },
};

/** latency in ms, throughput in kilobits per second. */
const NETWORKS: Record<string, { latency: number; down: number; up: number }> = {
  'slow-3g': { latency: 2000, down: 400, up: 400 },
  'fast-3g': { latency: 562, down: 1600, up: 750 },
  '4g': { latency: 170, down: 9000, up: 1500 },
};

/** What is currently overridden per tab, so results can say so. */
const active = new Map<number, Map<string, string>>();
chrome.tabs.onRemoved.addListener((tabId) => active.delete(tabId));

/** Media feature values per tab (set ones only); setEmulatedMedia replaces the full list, so every call sends all of them. */
const media = new Map<number, Partial<Record<MediaKey, string>>>();
chrome.tabs.onRemoved.addListener((tabId) => media.delete(tabId));

const describeState = (tabId: number) => {
  const state = active.get(tabId);
  return state?.size ? [...state].map(([k, v]) => `${k}: ${v}`).join('; ') : 'none (normal browsing)';
};

async function reset(tabId: number) {
  await Promise.all([
    send(tabId, 'Emulation.clearDeviceMetricsOverride'),
    send(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: false }),
    send(tabId, 'Emulation.setUserAgentOverride', { userAgent: '' }),
    // Chrome may keep a colour-scheme override after this; set "light" or "dark" explicitly to be sure.
    send(tabId, 'Emulation.setEmulatedMedia', { media: '', features: mediaFeatures({}) }),
    // Chrome rejects an empty override when none was set.
    active.get(tabId)?.has('timezone') ? send(tabId, 'Emulation.setTimezoneOverride', { timezoneId: '' }).catch(() => {}) : undefined,
    send(tabId, 'Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
    // Chrome rejects clearing a geolocation / throttling / headers that were never set, so only undo what this tab carries.
    active.get(tabId)?.has('cpu') ? send(tabId, 'Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {}) : undefined,
    active.get(tabId)?.has('geolocation') ? send(tabId, 'Emulation.clearGeolocationOverride').catch(() => {}) : undefined,
    active.get(tabId)?.has('headers') ? send(tabId, 'Network.setExtraHTTPHeaders', { headers: {} }).catch(() => {}) : undefined,
  ]);
  active.delete(tabId);
  media.delete(tabId);
  pinSession(tabId, false);
}

export const emulationTools = {
  browser_emulate: tabTool(async (args, ctx) => {
    const tab = await prepareTab(ctx, 'Giả lập');
    const tabId = tab.id!;
    if (args.reset) {
      await reset(tabId);
      return text(`${await pageHeader(tab)}\nEmulation reset.`);
    }
    const state = active.get(tabId) ?? new Map<string, string>();
    const device = args.device ? DEVICES[String(args.device)] : undefined;
    if (args.device && args.device !== 'desktop' && !device) throw new ToolError('device must be one of desktop, iphone, android, ipad.');

    if (args.device === 'desktop') {
      await Promise.all([
        send(tabId, 'Emulation.clearDeviceMetricsOverride'),
        send(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: false }),
        send(tabId, 'Emulation.setUserAgentOverride', { userAgent: '' }),
      ]);
      state.delete('viewport');
      state.delete('userAgent');
    }
    if (device || args.width !== undefined || args.height !== undefined) {
      const width = Number(args.width ?? device?.width ?? 1280);
      const height = Number(args.height ?? device?.height ?? 800);
      const mobile = args.mobile ?? device?.mobile ?? false;
      await send(tabId, 'Emulation.setDeviceMetricsOverride', {
        width, height, mobile: !!mobile, deviceScaleFactor: Number(args.deviceScaleFactor ?? device?.deviceScaleFactor ?? 0),
      });
      await send(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: !!mobile });
      state.set('viewport', `${width}x${height}${mobile ? ' mobile' : ''}`);
    }
    const userAgent = args.userAgent ?? device?.userAgent;
    if (userAgent) {
      await send(tabId, 'Emulation.setUserAgentOverride', { userAgent: String(userAgent) });
      state.set('userAgent', String(userAgent).slice(0, 60));
    }
    const mediaArgs: [MediaKey, unknown, string[]][] = [
      ['colorScheme', args.colorScheme, ['light', 'dark', 'none']],
      ['reducedMotion', args.reducedMotion, ['reduce', 'no-preference', 'none']],
      ['forcedColors', args.forcedColors, ['active', 'none']],
      ['contrast', args.contrast, ['more', 'less', 'no-preference', 'none']],
    ];
    if (mediaArgs.some(([, v]) => v !== undefined)) {
      const values = media.get(tabId) ?? {};
      for (const [key, v, allowed] of mediaArgs) {
        if (v === undefined) continue;
        if (!allowed.includes(String(v))) throw new ToolError(`${key} must be one of ${allowed.join(', ')}.`);
        if (v === 'none') {
          delete values[key];
          state.delete(key);
        } else {
          values[key] = String(v);
          state.set(key, String(v));
        }
      }
      await send(tabId, 'Emulation.setEmulatedMedia', { media: '', features: mediaFeatures(values) });
      media.set(tabId, values);
    }
    if (args.cpuThrottling !== undefined) {
      const problem = checkCpuThrottling(args.cpuThrottling);
      if (problem) throw new ToolError(problem);
      const rate = args.cpuThrottling as number;
      await send(tabId, 'Emulation.setCPUThrottlingRate', { rate });
      rate === 1 ? state.delete('cpu') : state.set('cpu', `${rate}x slowdown`);
    }
    if (args.geolocation !== undefined) {
      const raw = String(args.geolocation);
      if (raw === 'none') {
        if (state.has('geolocation')) await send(tabId, 'Emulation.clearGeolocationOverride');
        state.delete('geolocation');
      } else {
        const geo = parseGeolocation(raw);
        if (typeof geo === 'string') throw new ToolError(geo);
        await send(tabId, 'Emulation.setGeolocationOverride', { ...geo, accuracy: 100 });
        state.set('geolocation', `${geo.latitude},${geo.longitude}`);
      }
    }
    if (args.extraHeaders !== undefined) {
      const problem = checkExtraHeaders(args.extraHeaders);
      if (problem) throw new ToolError(problem);
      const headers = args.extraHeaders as Record<string, string>;
      await send(tabId, 'Network.setExtraHTTPHeaders', { headers });
      // Values may hold tokens, so the state line lists names only.
      const names = Object.keys(headers);
      names.length ? state.set('headers', `${names.join(', ')} (values hidden)`) : state.delete('headers');
    }
    if (args.timezone) {
      await send(tabId, 'Emulation.setTimezoneOverride', { timezoneId: String(args.timezone) });
      state.set('timezone', String(args.timezone));
    }
    if (args.offline !== undefined || args.network) {
      const preset = args.network && args.network !== 'none' ? NETWORKS[String(args.network)] : undefined;
      if (args.network && args.network !== 'none' && !preset) throw new ToolError('network must be one of none, slow-3g, fast-3g, 4g.');
      const offline = !!args.offline;
      await send(tabId, 'Network.emulateNetworkConditions', {
        offline,
        latency: preset?.latency ?? 0,
        downloadThroughput: preset ? preset.down * 125 : -1,
        uploadThroughput: preset ? preset.up * 125 : -1,
      });
      offline || preset ? state.set('network', offline ? 'offline' : String(args.network)) : state.delete('network');
    }
    active.set(tabId, state);
    pinSession(tabId, state.size > 0);
    return text(`${await pageHeader(tab)}\nEmulation now: ${describeState(tabId)}. Reload the page (browser_navigate action "reload") to apply the user agent to the page's requests; use reset:true to undo.`);
  }),
};
