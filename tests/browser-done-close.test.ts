// browser_done: by default it leaves every tab open; with closeTabs it closes only the tabs the agent
// opened itself and keeps the ones the user already had.

import { beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as Record<string, unknown>).__GATEWAY_URL__ = "http://localhost";
(globalThis as Record<string, unknown>).__LOCAL_PORT__ = 47821;
const closed: number[] = [];
const owned = new Map<number, boolean>(); // tabId -> opened by the agent
let failOn = new Set<number>();

vi.mock('../extension/src/background/tools/types', () => ({
  freeTool: (run: unknown) => ({ run, scope: 'free' }),
  text: (t: string) => ({ content: [{ type: 'text', text: t }] }),
}));
vi.mock('../extension/src/background/cdp', () => ({ detach: async () => {} }));
vi.mock('../extension/src/background/tools/overlay', () => ({ hideAgentBar: async () => {} }));
vi.mock('../extension/src/background/tools/agents', () => ({
  tabsOf: async () => [...owned.keys()],
  openedBy: (_agent: string, id: number) => owned.get(id) === true,
}));
vi.mock('../extension/src/background/tools/tabs', () => ({
  closeTab: async (id: number) => {
    if (failOn.has(id)) throw new Error('page says "secret dialog text"');
    closed.push(id);
  },
}));

const run = async (args: Record<string, unknown>) => {
  const { sessionTools } = await import('../extension/src/background/tools/session');
  const res = await sessionTools.browser_done.run(args, { agent: 'a' } as never);
  return (res as { content: { text: string }[] }).content.map((c) => c.text).join('\n');
};

beforeEach(() => {
  closed.length = 0;
  failOn = new Set();
  owned.clear();
  owned.set(1, true);
  owned.set(2, true);
  owned.set(3, false); // the user's own tab
});

describe('browser_done closeTabs', () => {
  it('leaves every tab open by default and nudges the agent', async () => {
    const out = await run({});
    expect(closed).toEqual([]);
    expect(out).toMatch(/stay open/);
    expect(out).toMatch(/closeTabs:true/);
  });

  it('closes the tabs the agent opened and keeps the user\'s', async () => {
    const out = await run({ closeTabs: true });
    expect(closed.sort()).toEqual([1, 2]);
    expect(out).toMatch(/closed 2 tabs/);
    expect(out).toMatch(/Kept 1 tab/);
  });

  it('reports a tab that would not close by id only, never quoting the error', async () => {
    failOn = new Set([2]);
    const out = await run({ closeTabs: true });
    expect(closed).toEqual([1]);
    expect(out).toMatch(/Could not close 1 tab \(2\)/);
    expect(out).not.toMatch(/secret dialog text/);
  });
});
