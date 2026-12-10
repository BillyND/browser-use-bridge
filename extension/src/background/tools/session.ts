// browser_done: the agent says it has finished, so its cursor and bar go away and Chrome's
// "is debugging" bar closes now instead of after the idle timeouts. With closeTabs it also closes
// the tabs the agent opened itself; tabs the user already had are never closed.

import { detach } from '../cdp';
import { openedBy, tabsOf } from './agents';
import { hideAgentBar } from './overlay';
import { closeTab } from './tabs';
import { freeTool, text } from './types';

const plural = (n: number) => `${n} tab${n === 1 ? '' : 's'}`;

export const sessionTools = {
  browser_done: freeTool(async (args, ctx) => {
    const tabs = await tabsOf(ctx.agent);
    await Promise.all(tabs.map(async (tabId) => {
      await hideAgentBar(tabId);
      await detach(tabId);
    }));
    if (args.closeTabs !== true) {
      const mine = tabs.filter((id) => openedBy(ctx.agent, id)).length;
      const hint = mine > 0 ? ` You opened ${plural(mine)} that are still open: next time pass closeTabs:true (or close them with browser_tabs "close").` : '';
      return text(`Finished: released ${plural(tabs.length)}. They stay open for the user; any later browser call starts again.${hint}`);
    }
    const mine = tabs.filter((id) => openedBy(ctx.agent, id));
    const results = await Promise.allSettled(mine.map((id) => closeTab(id)));
    const closed = mine.filter((_, i) => results[i].status === 'fulfilled');
    // Only ids: a close error may quote a page's dialog text.
    const failed = mine.filter((_, i) => results[i].status === 'rejected');
    const kept = tabs.length - mine.length;
    return text(
      `Finished: closed ${plural(closed.length)} you opened${closed.length ? ` (${closed.join(', ')})` : ''}.` +
        (kept ? ` Kept ${plural(kept)} that were not opened by you (the user's own tabs).` : '') +
        (failed.length ? ` Could not close ${plural(failed.length)} (${failed.join(', ')}): check browser_tabs "list".` : '') +
        ' Any later browser call starts again.',
    );
  }),
};
