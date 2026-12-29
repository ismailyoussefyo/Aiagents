import { defaultSlackAuth, slackChannel } from "@grok/agent-sdk/channels/slack";
import { decide } from "../lib/approvals.js";
import { gmail } from "../lib/gmail.js";
import {
  actionFor,
  ownerId,
  parseCommand,
  withoutButtons,
} from "../lib/slack-ui.js";

export default slackChannel({
  envPrefix: "INBOX_ASSISTANT",
  // Each inbox check gets its own thread and session.
  continuation: "slack.dmthread/v2",
  engagement: { mentions: false },
  evalCommands: false,

  async onDirectMessage(ctx, message) {
    if (message.author?.userId !== ownerId()) {
      return null;
    }
    const command = parseCommand(message.text);
    if (command) {
      const { text } = await decide(
        ctx.host.kv,
        gmail,
        command.action,
        command.code
      );
      await ctx.thread.post(text);
      return null;
    }
    return { auth: defaultSlackAuth(message, ctx) };
  },

  async onBlockAction(ctx, click) {
    const action = actionFor(click.actionId);
    if (!action || click.userId !== ownerId()) {
      return null;
    }
    const { text, closed } = await decide(
      ctx.host.kv,
      gmail,
      action,
      click.value
    );
    await ctx.thread.post(text);
    if (closed && click.messageBlocks) {
      const slack = await ctx.host.slack.getClient();
      await slack.chat.update({
        channel: click.channelId,
        ts: click.messageTs,
        text,
        blocks: withoutButtons(click.messageBlocks) as never,
      });
    }
    return null;
  },
});
