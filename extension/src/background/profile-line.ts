// With several Chrome profiles in use the agent should see which one answered: a trusted line ahead of the
// result (outside the untrusted envelope). Only for a profile the user named, and not on errors. The audit log
// keeps the original content, so its summaries never start with this line. Pure so it can be unit tested.

import type { ToolContent } from '../../../shared/protocol';
import { DEFAULT_LABEL } from '../../../shared/profile-label';

export function withProfileLine(label: string, content: ToolContent[], isError?: boolean): ToolContent[] {
  if (label === DEFAULT_LABEL || isError) return content;
  return [{ type: 'text', text: `Profile: ${label}` }, ...content];
}
