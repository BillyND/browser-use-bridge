// Service worker entry: wires the connection, tool execution, popup and login.

import type { RuntimeMessage } from '../messages';
import { detach, detachAll, installCdpListeners } from './cdp';
import { cloud, local, onCallCancelled, onToolCall, setLocalMode } from './connection';
import { handleFrameIdentified } from './frames';
import { withProfileLine } from './profile-line';
import { isDefaultLabel, suggestLabelFromEmail } from '../../../shared/profile-label';
import type { ToolContent } from '../../../shared/protocol';
import { answer, pendingPrompts } from './policy/approvals';
import { failureText } from './policy/guard';
import { OPEN_TAG } from './policy/untrusted';
import { GATEWAY_URL, labelLoaded, profile, clearActivity, getAccount, getAgentTab, logActivity, notify, popupState, setAccount, setPaused, setProfileLabel, setStatus, state } from './state';
import { DEFAULT_AGENT } from './tools/agent-id';
import { clearAgentStops, stopAgent } from './tools/agent-stop';
import { agentsReady, lastOwnerOf, nameOf, retitleAll, tabsOf } from './tools/agents';
import { hideAgentBar, runTool, showAgentBar, type ToolResult } from './tools';
import { TrustedError } from './tools/types';

const KEEPALIVE_ALARM = 'keepalive';

const connectAll = () => {
  void cloud.connect();
  void local.connect();
};

installCdpListeners();

// Calls arrive from the cloud and the local server alike and run concurrently;
// runTool serialises what must not interleave (mouse and keyboard input) per agent.

/** Calls running now, by relay call id, so the relay can cancel one it stopped waiting for. */
const running = new Map<string, AbortController>();

onCallCancelled((id) => running.get(id)?.abort(new TrustedError('The relay stopped waiting for this call, so Helmsman gave up on it.')));

onToolCall(async (msg, endpoint) => {
  const started = Date.now();
  const cancel = new AbortController();
  running.set(msg.id, cancel);
  // Every call gets an answer, even if something below fails in a way the tool code did not expect;
  // otherwise the agent waits for the relay's full timeout.
  const result = await runTool(msg.tool, msg.args, msg.agent, { timeoutMs: msg.timeoutMs, signal: cancel.signal })
    .catch((e: unknown): ToolResult => ({
      content: [{ type: 'text', text: `Helmsman hit an internal error while running "${msg.tool}"; try again.\n${failureText(e)}` }],
      isError: true,
      audit: { outcome: 'error' },
    }))
    .finally(() => running.delete(msg.id));
  endpoint.send({ type: 'result', id: msg.id, content: withProfileLine(profile.label, result.content, result.isError), isError: result.isError });
  await logActivity({
    t: started,
    tool: msg.tool,
    summary: summaryOf(result.content),
    ok: !result.isError,
    agent: nameOf(msg.agent ?? DEFAULT_AGENT),
    ...result.audit,
  });
});

/** The first line of what the tool returned (inside the envelope when there is one), for the activity log. */
function summaryOf(content: ToolContent[]): string {
  const texts = content.flatMap((c) => (c.type === 'text' ? [c.text] : []));
  const wrapped = texts.find((t) => t.includes(OPEN_TAG));
  const body = wrapped ? wrapped.slice(wrapped.indexOf(OPEN_TAG) + OPEN_TAG.length) : (texts[0] ?? '');
  return (body.split('\n').find((l) => l.trim()) ?? 'screenshot').slice(0, 140);
}

/** Tells the gateway this profile's label, so the consent page can show it next to the connection code. Best effort. */
async function pushLabel(): Promise<void> {
  const account = await getAccount();
  if (!account) return;
  await labelLoaded;
  await fetch(`${GATEWAY_URL}/ext/label`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: profile.label }),
  }).catch(() => {});
}

/** Registers this Chrome with the gateway and gets its connection code. */
async function register(password = ''): Promise<void> {
  await labelLoaded;
  setStatus('connecting');
  let res: Response;
  try {
    res = await fetch(`${GATEWAY_URL}/ext/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, label: profile.label }),
    });
  } catch {
    setStatus('signed-out', 'network');
    return;
  }
  const body = (await res.json().catch(() => ({}))) as { token?: string; code?: string; error?: string };
  if (!res.ok || !body.token || !body.code) {
    state.needsPassword = body.error === 'password_required' || body.error === 'wrong_password';
    setStatus('not-allowed', body.error === 'wrong_password' ? 'wrong_password' : state.needsPassword ? undefined : 'server');
    return;
  }
  state.needsPassword = false;
  await setAccount({ token: body.token, code: body.code });
  await cloud.reconnectNow();
}

/** The user renamed this profile: store it, let running calls finish, then tell the local hub under the new name. */
async function changeLabel(raw: string): Promise<void> {
  if (!(await setProfileLabel(raw))) return;
  void pushLabel();
  void retitleAll().catch(() => {});
  const deadline = Date.now() + 30_000;
  while (running.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  await local.reconnectNow();
}

/** Window after Stop during which new calls are refused, so the agent drops its queued steps. */
const STOP_GRACE_MS = 8_000;

/**
 * On-page Stop: cancel what is running and end this task, without turning the agent off.
 * Pressed on a tab an agent holds, it stops only that agent so the others keep working.
 */
async function stop(pressedOn?: number) {
  // The Stop message can be what wakes the service worker: read who owns the tab before deciding.
  await agentsReady;
  // The agent whose bar the tab shows, even if it has been idle past its lease.
  const agent = pressedOn === undefined ? undefined : lastOwnerOf(pressedOn);
  if (agent) {
    stopAgent(agent, STOP_GRACE_MS);
    for (const tab of await tabsOf(agent)) {
      await hideAgentBar(tab).catch(() => {});
      await detach(tab).catch(() => {});
    }
    notify();
    return;
  }
  state.stoppedUntil = Date.now() + STOP_GRACE_MS;
  state.abort.abort();
  state.abort = new AbortController();
  const tabId = await getAgentTab();
  if (tabId !== undefined) await hideAgentBar(tabId).catch(() => {});
  await detachAll();
  notify();
}

/** Popup switch off: cancel everything and refuse calls until it is turned back on. */
async function pause() {
  await setPaused(true);
  state.abort.abort();
  state.abort = new AbortController();
  const tabId = await getAgentTab();
  if (tabId !== undefined) await showAgentBar(tabId, '').catch(() => {});
  await detachAll();
  notify();
}

async function resume() {
  state.stoppedUntil = 0;
  clearAgentStops();
  await setPaused(false);
  const tabId = await getAgentTab();
  if (tabId !== undefined) await showAgentBar(tabId, 'Sẵn sàng').catch(() => {});
  notify();
}

chrome.runtime.onMessage.addListener((msg: RuntimeMessage, _sender, sendResponse) => {
  switch (msg?.type) {
    case 'frame-identified':
      handleFrameIdentified(msg);
      return false;
    case 'get-state':
      void popupState().then((s) => sendResponse({ ...s, pending: pendingPrompts() }));
      return true;
    case 'approval-decision':
      // Page prompts and the popup answer through here; the page script runs in an isolated world, so a web page cannot.
      answer(msg.id, msg.choice);
      return false;
    case 'clear-log':
      void clearActivity();
      return false;
    case 'open-audit':
      void chrome.tabs.create({ url: chrome.runtime.getURL('audit.html') });
      return false;
    case 'connect':
      void register(msg.password);
      return false;
    case 'logout':
      void (async () => {
        const account = await getAccount();
        cloud.disconnect();
        await detachAll();
        if (account) {
          await fetch(`${GATEWAY_URL}/ext/forget`, { method: 'POST', headers: { Authorization: `Bearer ${account.token}` } }).catch(() => {});
        }
        await setAccount(null);
        setStatus('signed-out');
      })();
      return false;
    case 'stop':
      void stop(_sender.tab?.id);
      return false;
    case 'pause':
      void pause();
      return false;
    case 'resume':
      void resume();
      return false;
    case 'reconnect':
      void cloud.reconnectNow();
      return false;
    case 'set-local':
      void setLocalMode(msg.enabled);
      return false;
    case 'set-label':
      void changeLabel(msg.label);
      return false;
  }
  return false;
});

/**
 * The popup closes the moment Chrome shows the permission prompt, so what happens after "Allow" lives here.
 * A click on "Suggest from Google account" (flagged by the popup) replaces the label; a grant from anywhere else
 * (the extension's details page) only fills in a label the user never chose.
 */
chrome.permissions.onAdded.addListener(async (added) => {
  if (!added.permissions?.includes('identity.email')) return;
  const { suggestLabelClick } = await chrome.storage.session.get('suggestLabelClick');
  await chrome.storage.session.remove('suggestLabelClick');
  await labelLoaded;
  if (!suggestLabelClick && !isDefaultLabel(profile.label)) return;
  try {
    const { email } = await chrome.identity.getProfileUserInfo({ accountStatus: chrome.identity.AccountStatus.ANY });
    const label = suggestLabelFromEmail(email);
    if (label) await changeLabel(label);
  } catch {
    // No Google account on this profile: the label stays as it is.
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  if (details.reason === 'install') {
    await chrome.tabs.create({ url: GATEWAY_URL });
  }
  connectAll();
});

chrome.runtime.onStartup.addListener(connectAll);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) connectAll();
});

self.addEventListener('online', () => void cloud.reconnectNow());
self.addEventListener('offline', () => setStatus('offline', 'offline'));

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if ((await getAgentTab()) === tabId) await chrome.storage.session.remove('agentTabId');
});

void chrome.alarms.get(KEEPALIVE_ALARM).then((a) => {
  if (!a) void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
});
connectAll();
void pushLabel(); // keeps the label's expiry fresh and covers a label set before this build

