// Several Chrome profiles through the real bundled local server, spoken to over stdio the way an AI client does.
// Chrome is replaced by fake extensions (one per profile) so the routing is what is under test; the extension's
// own label handling is covered by the unit tests. Uses its own port, never the user's 47821.

import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import path from 'node:path';
import WebSocket from 'ws';
import { StdioMcpClient } from './fixtures/mcp-stdio-client';

const PORT = Number(process.env.HELMSMAN_PORT ?? 47921) + 5;
const BUNDLE = path.resolve('local/helmsman-mcp.mjs');

/** A stand-in for one Chrome profile: answers every call with its own name and counts them. */
class FakeProfile {
  calls = 0;
  closeCode?: number;
  private constructor(readonly ws: WebSocket) {}
  static async connect(label: string, instance: string, name = label): Promise<FakeProfile> {
    for (let attempt = 0; ; attempt++) {
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${PORT}/?label=${label}&instance=${instance}`, 'cma.v1', { origin: 'chrome-extension://fakeextensionid' });
        await new Promise<void>((resolve, reject) => {
          ws.once('open', () => resolve());
          ws.once('error', reject);
        });
        const profile = new FakeProfile(ws);
        ws.on('message', (d) => {
          const m = JSON.parse(d.toString());
          if (m.type !== 'call') return;
          profile.calls++;
          ws.send(JSON.stringify({ type: 'result', id: m.id, content: [{ type: 'text', text: `answered by ${name}` }] }));
        });
        ws.on('close', (code) => (profile.closeCode = code));
        return profile;
      } catch (e) {
        if (attempt > 40) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
}

test.describe.configure({ mode: 'serial' });

test.describe('several Chrome profiles, one local server', () => {
  const clients: StdioMcpClient[] = [];
  const profiles: FakeProfile[] = [];
  test.afterAll(async () => {
    for (const p of profiles) p.ws.terminate();
    await Promise.all(clients.map((c) => c.close()));
  });

  test('a malformed HELMSMAN_TARGET stops the server at startup instead of guessing', async () => {
    const child = spawn(process.execPath, [BUNDLE], { env: { ...process.env, HELMSMAN_PORT: String(PORT + 1), HELMSMAN_TARGET: 'Work Profile' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
    expect(code).toBe(1);
    expect(stderr).toContain('not a valid profile label');
  });

  test('each MCP entry reaches only the profile it is bound to', async () => {
    const work = new StdioMcpClient('entry-work', PORT, BUNDLE, undefined, { HELMSMAN_TARGET: 'work' });
    const personal = new StdioMcpClient('entry-personal', PORT, BUNDLE, undefined, { HELMSMAN_TARGET: 'personal' });
    clients.push(work, personal);
    await work.initialize();
    await personal.initialize();
    profiles.push(await FakeProfile.connect('work', 'aaaaaa11'), await FakeProfile.connect('personal', 'bbbbbb22'));

    // One of the two processes owns the port (the hub), the other is its peer: both must route correctly.
    for (let i = 0; i < 3; i++) {
      expect((await work.call('browser_tabs', { action: 'list' })).text).toContain('answered by work');
      expect((await personal.call('browser_tabs', { action: 'list' })).text).toContain('answered by personal');
    }
    expect(profiles[0]!.calls).toBe(3);
    expect(profiles[1]!.calls).toBe(3);
  });

  test('with two profiles connected, an entry without a target runs nothing and lists the labels', async () => {
    const loose = new StdioMcpClient('entry-loose', PORT, BUNDLE);
    clients.push(loose);
    await loose.initialize();
    const before = profiles.map((p) => p.calls);
    const result = await loose.call('browser_tabs', { action: 'list' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('HELMSMAN_TARGET');
    expect(result.text).toContain("'work'");
    expect(result.text).toContain("'personal'");
    expect(profiles.map((p) => p.calls)).toEqual(before);
  });

  test('a second Chrome install claiming a label in use is refused and the first keeps working', async () => {
    const intruder = await FakeProfile.connect('work', 'cccccc33', 'intruder');
    profiles.push(intruder);
    await expect.poll(() => intruder.closeCode, { timeout: 3000 }).toBe(4001);
    const work = clients[0]!;
    expect((await work.call('browser_tabs', { action: 'list' })).text).toContain('answered by work');
    expect(intruder.calls).toBe(0);
  });
});
