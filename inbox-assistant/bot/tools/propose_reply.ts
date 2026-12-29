import { defineTool } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { propose } from "../lib/approvals.js";
import { gmail } from "../lib/gmail.js";
import { replyCard, requireOwnerThread } from "../lib/slack-ui.js";

export default defineTool({
  description:
    "Show the owner a reply to one email, with Send and Skip buttons. This does not send it. Calling it again for the same email replaces the earlier reply.",
  inputSchema: z.object({
    messageId: z.string().regex(/^[0-9a-f]+$/i),
    // Slack shows at most 3000 characters in one block.
    reply: z.string().trim().min(1).max(2900),
  }),
  effect: "write",
  async execute({ messageId, reply }, ctx) {
    const { channel, threadTs } = requireOwnerThread(ctx.session.auth);
    const slack = await ctx.host.slack.getClient();
    const email = await gmail.getEmail(messageId);
    const proposal = await propose(ctx.host.kv, email, reply);
    await slack.chat.postMessage({
      channel,
      thread_ts: threadTs,
      text: `Reply ${proposal.code} is ready for your approval.`,
      blocks: replyCard(proposal, email.text) as never,
    });
    return { code: proposal.code, status: "waiting for the owner" };
  },
});
