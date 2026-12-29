import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { listPending } from "../lib/approvals.js";
import { requireOwnerThread } from "../lib/slack-ui.js";

export default defineTool({
  description: "List the replies that are waiting for the owner's approval.",
  inputSchema: z.object({}),
  effect: "read",
  async execute(_input, ctx) {
    requireOwnerThread(ctx.session.auth);
    const proposals = await listPending(ctx.host.kv);
    return {
      pending: proposals.map(({ code, messageId, to, subject, body }) => ({
        code,
        messageId,
        to,
        subject,
        reply: body,
      })),
    };
  },
});
