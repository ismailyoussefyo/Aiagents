import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { setAside } from "../lib/approvals.js";
import { requireOwnerThread } from "../lib/slack-ui.js";

export default defineTool({
  description:
    "Mark one email as handled without a reply, so later checks leave it out. Use `newsletter` for newsletters and marketing, and `needs_info` when you must ask the owner something first.",
  inputSchema: z.object({
    messageId: z.string().regex(/^[0-9a-f]+$/i),
    reason: z.enum(["newsletter", "needs_info"]),
  }),
  effect: "idempotent",
  async execute({ messageId, reason }, ctx) {
    requireOwnerThread(ctx.session.auth);
    await setAside(ctx.host.kv, messageId, reason);
    return { messageId, reason };
  },
});
