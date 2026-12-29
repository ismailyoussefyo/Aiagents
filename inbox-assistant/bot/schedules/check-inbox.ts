import { buildSlackAuthContext } from "@grok/agent-sdk/channels/slack";
import { defineSchedule } from "@grok/agent-sdk/schedules";
import { collectNew } from "../lib/approvals.js";
import { gmail } from "../lib/gmail.js";
import { ownerId } from "../lib/slack-ui.js";

const FIRST_HOUR = 8;
const LAST_HOUR = 20;

export function cairoHour(now: Date): number {
  return Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(now)
  );
}

export default defineSchedule({
  // Cron runs in UTC, and Cairo changes its clocks, so check the hour in code.
  cron: "0 * * * *",
  async run({ host, receive, waitUntil }) {
    const hour = cairoHour(new Date());
    if (hour < FIRST_HOUR || hour > LAST_HOUR) {
      return;
    }

    let count = 0;
    let failure: string | undefined;
    try {
      count = (await collectNew(host.kv, gmail)).emails.length;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (count === 0 && failure === undefined) {
      return;
    }

    const owner = ownerId();
    const slack = await host.slack.getClient();
    const channel = (await slack.conversations.open({ users: owner })).channel?.id;
    if (!channel) {
      throw new Error("Slack did not open the owner's direct message.");
    }
    if (failure !== undefined) {
      await slack.chat.postMessage({
        channel,
        text: `I couldn't check your inbox. ${failure}`,
      });
      return;
    }

    const { ts } = await slack.chat.postMessage({
      channel,
      text: `${count} new ${count === 1 ? "email" : "emails"} to look at. Details are in this thread.`,
    });
    const teamId = (await slack.auth.test()).team_id;
    if (!ts || !teamId) {
      throw new Error("Slack did not return the message or workspace id.");
    }
    waitUntil(
      receive("slack", {
        message: "Check the inbox.",
        target: { channelId: channel, threadTs: ts, teamId },
        // The owner's own identity, so their replies continue this session.
        auth: buildSlackAuthContext({
          channelId: channel,
          threadTs: ts,
          teamId,
          userId: owner,
        }),
      })
    );
  },
});
