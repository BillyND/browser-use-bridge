// One real Chromium profile that the user named "work": the popup field, the tab group title, the trusted
// "Profile:" line on results, and the cloud consent page that shows the label before the grant.
// Several profiles at once are covered at the protocol level in multi-label.e2e.ts and local-routing.test.ts.

import { expect, request as http, test } from '@playwright/test';
import crypto from 'node:crypto';
import { call, GATEWAY, startHarness, stopHarness, type Harness } from './support/harness';

let h: Harness;
test.beforeAll(async () => {
  h = await startHarness();
});
test.afterAll(async () => {
  await stopHarness(h);
});

test.describe.configure({ mode: 'serial' });

test('naming the profile shows on the tab group and on every result', async () => {
  const popup = await h.ctx.newPage();
  await popup.goto(`chrome-extension://${new URL(h.sw.url()).host}/popup.html`);
  await popup.fill('#profile-label', 'Work');
  await popup.press('#profile-label', 'Enter');
  await expect.poll(() => h.sw.evaluate(async () => (await chrome.storage.local.get('profileLabel')).profileLabel)).toBe('work');
  await expect(popup.locator('#profile-label')).toHaveValue('work');

  const opened = await call('browser_tabs', { action: 'new', url: `${new URL(h.fixtures.url).origin}/index.html` }, 'e2e-profile');
  expect(opened.isError, opened.text).toBeFalsy();
  expect(opened.text.split('\n')[0]).toBe('Profile: work');
  await expect
    .poll(() => h.sw.evaluate(async () => (await chrome.tabGroups.query({})).map((g) => g.title ?? '')))
    .toContainEqual(expect.stringMatching(/^\[work\] /));
  await popup.close();
});

test('the consent page names the profile before the grant, in two steps', async () => {
  const popup = await h.ctx.newPage();
  await popup.goto(`chrome-extension://${new URL(h.sw.url()).host}/popup.html`);
  // A fresh device registers with the label the user chose.
  await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'logout' }));
  await expect(popup.locator('#signed-in')).toBeHidden();
  await popup.locator('#login').click();
  await expect(popup.locator('#code')).toHaveText(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/, { timeout: 15_000 });
  const code = (await popup.locator('#code').textContent())!;

  const api = await http.newContext({ baseURL: GATEWAY, extraHTTPHeaders: { 'cf-connecting-ip': `10.1.${Date.now() % 250}.${Math.floor(Math.random() * 250)}` } });
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const reg = await (await api.post('/oauth/register', {
    data: { client_name: 'ChatGPT', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] },
  })).json();
  const challenge = crypto.createHash('sha256').update(crypto.randomBytes(32).toString('base64url')).digest('base64url');
  const query = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: redirectUri, state: 's1', code_challenge: challenge, code_challenge_method: 'S256', scope: 'browser', resource: `${GATEWAY}/mcp` });
  const consent = await (await api.get(`/authorize?${query}`)).text();
  expect(consent).toContain('value="check"');
  const handle = /name="handle" value="([^"]+)"/.exec(consent)![1];

  // A wrong code reveals no label and counts against the limiter.
  const wrong = await api.post('/authorize', { form: { handle, decision: 'check', code: 'AAAAA-AAAAA', client_name: 'ChatGPT' }, maxRedirects: 0 });
  expect(wrong.status()).toBe(400);
  expect(await wrong.text()).not.toContain('<b>work</b>');

  // Step one: the right code shows the label and asks to confirm; nothing is granted yet.
  const check = await api.post('/authorize', { form: { handle, decision: 'check', code, client_name: 'ChatGPT' }, maxRedirects: 0 });
  expect(check.status()).toBe(200);
  const page = await check.text();
  expect(page).toContain('<b>work</b>');
  expect(page).toContain('value="approve"');

  // Step two: approving with the code the page carried completes the authorization.
  const approved = await api.post('/authorize', { form: { handle, decision: 'approve', code, client_name: 'ChatGPT' }, maxRedirects: 0 });
  expect(approved.status()).toBe(302);
  expect(new URL(approved.headers()['location']).origin).toBe('https://chatgpt.com');
  await popup.close();
});
