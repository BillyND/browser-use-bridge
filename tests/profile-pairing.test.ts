// The profile label on the gateway side: stored next to the device, read for the consent page, cleaned up
// when the device is forgotten. Uses an in-memory KV; the Durable Object and OAuth provider are stubbed.

import { describe, expect, it } from 'vitest';
import { consentPage } from '../worker/src/pages';
import { deviceForCode, forgetDevice, isActiveDevice, labelForDevice, registerDevice, setDeviceLabel } from '../worker/src/pairing';
import type { Env } from '../worker/src/env';

function fakeEnv(): { env: Env; kv: Map<string, { value: string; ttl?: number }> } {
  const kv = new Map<string, { value: string; ttl?: number }>();
  const OAUTH_KV = {
    get: async (k: string) => kv.get(k)?.value ?? null,
    put: async (k: string, value: string, opts?: { expirationTtl?: number }) => void kv.set(k, { value, ttl: opts?.expirationTtl }),
    delete: async (k: string) => void kv.delete(k),
  };
  const env = {
    OAUTH_KV,
    TOKEN_SECRET: 'x'.repeat(40),
    OAUTH_PROVIDER: { listUserGrants: async () => ({ items: [], cursor: undefined }), revokeGrant: async () => {} },
    HUB: { idFromName: (n: string) => n, get: () => ({ forget: async () => {} }) },
  } as unknown as Env;
  return { env, kv };
}

async function register(env: Env, label?: unknown) {
  const r = await registerDevice(env, '', label);
  if (!r.ok) throw new Error('register failed');
  const device = (await deviceForCode(env, r.code))!;
  return { device, code: r.code };
}

describe('profile label on the gateway', () => {
  it('stores the label sent at registration, with an expiry', async () => {
    const { env, kv } = fakeEnv();
    const { device } = await register(env, 'work');
    expect(await labelForDevice(env, device)).toBe('work');
    expect(kv.get(`label:${device}`)?.ttl).toBeGreaterThan(0);
  });

  it('ignores a malformed label at registration (no label, device still works)', async () => {
    const { env } = fakeEnv();
    const { device } = await register(env, '<script>');
    expect(await labelForDevice(env, device)).toBeNull();
    expect(await isActiveDevice(env, device)).toBe(true);
  });

  it('updates the label and rejects malformed values', async () => {
    const { env } = fakeEnv();
    const { device } = await register(env, 'work');
    expect(await setDeviceLabel(env, device, 'personal')).toBe(true);
    expect(await labelForDevice(env, device)).toBe('personal');
    for (const bad of ['Personal', 'a b', '', 5, undefined, '<img>']) expect(await setDeviceLabel(env, device, bad)).toBe(false);
    expect(await labelForDevice(env, device)).toBe('personal');
  });

  it('does not write or reveal a label for a device that was forgotten', async () => {
    const { env, kv } = fakeEnv();
    const { device } = await register(env, 'work');
    await forgetDevice(env, device);
    expect(kv.has(`label:${device}`)).toBe(false);
    expect(await setDeviceLabel(env, device, 'work')).toBe(false);
    expect(kv.has(`label:${device}`)).toBe(false);
    expect(await labelForDevice(env, device)).toBeNull();
  });

  it('hides a stale label once the device record is gone', async () => {
    const { env, kv } = fakeEnv();
    const { device } = await register(env, 'work');
    kv.delete(`device:${device}`);
    expect(await labelForDevice(env, device)).toBeNull();
  });
});

describe('consent page, two steps', () => {
  const base = { clientName: 'Claude', redirectHost: 'claude.ai', redirectIsLoopback: false, handle: 'h1' };

  it('first step asks for the code and continues with "check"', () => {
    const html = consentPage(base);
    expect(html).toContain('name="code"');
    expect(html).toContain('value="check"');
    expect(html).not.toContain('value="approve"');
  });

  it('second step shows the label, keeps the code hidden and grants on "approve"', () => {
    const html = consentPage({ ...base, confirm: { code: 'K7QX2-MN4PD', label: 'work' } });
    expect(html).toContain('<b>work</b>');
    expect(html).toContain('type="hidden" name="code" value="K7QX2-MN4PD"');
    expect(html).toContain('value="approve"');
    expect(html).not.toContain('value="check"');
  });

  it('says so when the profile has no label', () => {
    const html = consentPage({ ...base, confirm: { code: 'K7QX2-MN4PD' } });
    expect(html).toContain('no label');
  });

  it('renders a hostile label inert', () => {
    const html = consentPage({ ...base, confirm: { code: 'K7QX2-MN4PD', label: '<img src=x onerror=alert(1)>' } });
    expect(html).not.toContain('<img src=x');
  });
});
