import type { AuthContext } from "@grok/agent-sdk";
import type { Action, Proposal } from "./approvals.js";

const ACTION_IDS: Record<string, Action> = {
  inbox_send: "send",
  inbox_skip: "skip",
};

export function ownerId(): string {
  const id = process.env.OWNER_SLACK_USER_ID;
  if (!id) {
    throw new Error("OWNER_SLACK_USER_ID is not set.");
  }
  return id;
}

/** Tools return private email, so they only run in the owner's Slack DM. */
export function requireOwnerThread(auth: AuthContext | null): {
  channel: string;
  threadTs: string;
} {
  const { user_id, channel_id, thread_ts } = auth?.attributes ?? {};
  if (
    auth?.authenticator !== "slack" ||
    user_id !== ownerId() ||
    !channel_id?.startsWith("D") ||
    !thread_ts
  ) {
    throw new Error("This tool only works in the owner's Slack direct message.");
  }
  return { channel: channel_id, threadTs: thread_ts };
}

/** The whole message must be the command: "send k7f2, but shorter" is not one. */
export function parseCommand(
  text: string
): { action: Action; code: string } | undefined {
  const match = /^(send|skip)\s+([a-z]\d[a-z]\d)[.!]?$/i.exec(text.trim());
  return match
    ? {
        action: match[1]!.toLowerCase() as Action,
        code: match[2]!.toLowerCase(),
      }
    : undefined;
}

export function actionFor(actionId: string): Action | undefined {
  return ACTION_IDS[actionId];
}

// plain_text shows the exact characters that will be sent. Slack would
// reformat mrkdwn, and email text could use it to disguise links.
const plain = (text: string) => ({ type: "plain_text", text, emoji: false });
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 3)}...` : text;

export function replyCard(proposal: Proposal, originalText: string) {
  const details = [
    `From: ${clip(proposal.from, 300)}`,
    `Subject: ${clip(proposal.subject, 300)}`,
    `Reply goes to: ${proposal.to}`,
  ].join("\n");
  return [
    { type: "section", text: plain(details) },
    {
      type: "context",
      elements: [plain(`They wrote: ${clip(originalText.replace(/\s+/g, " "), 400) || "(no text)"}`)],
    },
    { type: "divider" },
    { type: "section", text: plain(proposal.body) },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "inbox_send",
          style: "primary",
          text: plain("Send"),
          value: proposal.code,
        },
        {
          type: "button",
          action_id: "inbox_skip",
          text: plain("Skip"),
          value: proposal.code,
        },
      ],
    },
    {
      type: "context",
      elements: [
        plain(
          `Or type "send ${proposal.code}" or "skip ${proposal.code}". To change it, tell me what to change in this thread.`
        ),
      ],
    },
  ];
}

export function withoutButtons(blocks: unknown[]): unknown[] {
  return blocks.filter(block => (block as { type?: string }).type !== "actions");
}
