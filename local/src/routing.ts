// Which Chrome profile (label) a call goes to. Pure: the hub keeps the state, this only decides.
//
// The user picks the profile in config (HELMSMAN_TARGET on the MCP entry); the agent never does. Without one:
// a single connected profile is used and then pinned for the life of that MCP process, so a profile that drops
// can never be silently replaced by another one; several profiles and no target is an error.

export type Route =
  /** Send the call to this label's relay; `pin` asks the caller to remember it. */
  | { kind: 'use'; label: string; pin?: boolean }
  /** No profile is connected yet: wait for the first one, then decide again. */
  | { kind: 'wait' }
  | { kind: 'error'; error: string };

export interface RouteInput {
  target?: string;
  /** Labels with a live extension connection right now. */
  connected: string[];
  /** The label this caller was first routed to, if any. */
  pinned?: string;
}

const list = (labels: string[]) => labels.map((l) => `'${l}'`).join(', ');

export const notConnectedText = (label: string, connected: string[]): string =>
  `Profile '${label}' is not connected${connected.length ? `; connected: ${list(connected)}` : ''}. Ask the user to open Chrome in that profile and check its label in the Helmsman popup.`;

export const manyProfilesText = (connected: string[]): string =>
  `Several Chrome profiles are connected (${list(connected)}) and this MCP entry does not say which to use, so nothing was run. ` +
  `Call browser_tabs with profile set to one of them to choose where to work (it is remembered for this session), or ask the user to set HELMSMAN_TARGET in this MCP server's env.`;

export const legacyPeerText = (connected: string[]): string =>
  `Several Chrome profiles are connected (${list(connected)}) but this MCP entry runs an older Helmsman that cannot choose one, so nothing was run. ` +
  `Ask the user to update it to the latest Helmsman and set HELMSMAN_TARGET.`;

export function route({ target, connected, pinned }: RouteInput): Route {
  if (target) return { kind: 'use', label: target };
  if (pinned) {
    if (connected.includes(pinned) || connected.length === 0) return { kind: 'use', label: pinned };
    return { kind: 'error', error: notConnectedText(pinned, connected) };
  }
  if (connected.length === 0) return { kind: 'wait' };
  if (connected.length === 1) return { kind: 'use', label: connected[0]!, pin: true };
  return { kind: 'error', error: manyProfilesText(connected) };
}
