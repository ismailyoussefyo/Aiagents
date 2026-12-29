import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createMemoryKv } from "@grok/agent-sdk/kv";
import { getSlackChannelOptions } from "@grok/agent-sdk/channels/slack";
import slackChannel from "../bot/channels/slack.js";
import {
  collectNew,
  decide,
  listPending,
  propose,
  setAside,
} from "../bot/lib/approvals.js";
import {
  addressOf,
  buildMime,
  GmailRejected,
  gmail as realGmail,
  parseEmail,
  type Email,
  type Gmail,
  type OutgoingReply,
} from "../bot/lib/gmail.js";
import {
  parseCommand,
  replyCard,
  requireOwnerThread,
} from "../bot/lib/slack-ui.js";
import checkInbox, { cairoHour } from "../bot/schedules/check-inbox.js";

const OWNER = "U_OWNER";
process.env.OWNER_SLACK_USER_ID = OWNER;

function email(messageId: string, extra: Partial<Email> = {}): Email {
  return {
    messageId,
    threadId: `t-${messageId}`,
    from: "Mona <mona@example.com>",
    replyTo: "mona@example.com",
    subject: "Hello",
    receivedAt: "2026-12-29T09:00:00.000Z",
    rfcMessageId: `<${messageId}@example.com>`,
    references: "",
    bulk: false,
    automated: false,
    text: "Hi there",
    truncated: false,
    ...extra,
  };
}

function fakeGmail(inbox: Email[] = []) {
  const sent: OutgoingReply[] = [];
  const fake: Gmail = {
    listUnreadIds: async () => inbox.map(e => e.messageId),
    getEmail: async id => inbox.find(e => e.messageId === id)!,
    hasLaterReply: async threadId => sent.some(s => s.threadId === threadId),
    sendReply: async reply => void sent.push(reply),
  };
  return { fake, sent };
}

let kv = createMemoryKv();
beforeEach(() => {
  kv = createMemoryKv();
});

test("sends the approved text once, even when approved twice at the same time", async () => {
  const { fake, sent } = fakeGmail();
  const { code } = await propose(kv, email("a1"), "Thanks!");
  await Promise.all([
    decide(kv, fake, "send", code),
    decide(kv, fake, "send", code),
  ]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.body, "Thanks!");
  assert.equal(sent[0]!.to, "mona@example.com");
  assert.deepEqual(await listPending(kv), []);
});

test("a changed reply needs a new approval", async () => {
  const { fake, sent } = fakeGmail();
  const first = await propose(kv, email("a1"), "First");
  const second = await propose(kv, email("a1"), "Second");
  assert.match((await decide(kv, fake, "send", first.code)).text, /replaced/);
  assert.equal(sent.length, 0);
  await decide(kv, fake, "send", second.code);
  assert.deepEqual(sent.map(s => s.body), ["Second"]);
  await assert.rejects(propose(kv, email("a1"), "Third"), /already sent/);
});

test("skipped, unknown and already-answered replies are never sent", async () => {
  const { fake, sent } = fakeGmail();
  const skipped = await propose(kv, email("a1"), "x");
  await decide(kv, fake, "skip", skipped.code);
  await decide(kv, fake, "send", skipped.code);
  await decide(kv, fake, "send", "z9z9");
  const answered = await propose(kv, email("a2"), "x");
  await decide(kv, { ...fake, hasLaterReply: async () => true }, "send", answered.code);
  assert.equal(sent.length, 0);
});

test("a refused send can be retried, an unconfirmed one cannot", async () => {
  const { fake, sent } = fakeGmail();
  const refused = await propose(kv, email("a1"), "x");
  await decide(
    kv,
    { ...fake, sendReply: async () => Promise.reject(new GmailRejected("no")) },
    "send",
    refused.code
  );
  await decide(kv, fake, "send", refused.code);
  assert.equal(sent.length, 1);

  const unconfirmed = await propose(kv, email("a2"), "x");
  await decide(
    kv,
    { ...fake, sendReply: async () => Promise.reject(new Error("timeout")) },
    "send",
    unconfirmed.code
  );
  await decide(kv, fake, "send", unconfirmed.code);
  assert.equal(sent.length, 1);
});

test("a check returns only unhandled mail, oldest first, at most 10", async () => {
  const inbox = Array.from({ length: 13 }, (_, i) => email(`b${i}`));
  inbox[12] = email("b12", { automated: true });
  const { fake } = fakeGmail(inbox);
  await setAside(kv, "b11", "newsletter");
  const { emails, remaining } = await collectNew(kv, fake);
  assert.deepEqual(emails.map(e => e.messageId), [
    "b10", "b9", "b8", "b7", "b6", "b5", "b4", "b3", "b2", "b1",
  ]);
  assert.equal(remaining, 1);
});

test("parses mail and picks the real reply address", () => {
  const raw = (headers: Record<string, string>, html = false) =>
    parseEmail({
      id: "a1",
      threadId: "t1",
      internalDate: "1767000000000",
      payload: {
        headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
        mimeType: "multipart/alternative",
        parts: [
          {
            mimeType: html ? "text/html" : "text/plain",
            body: {
              data: Buffer.from(html ? "<p>مرحبا &amp; hi</p>" : "مرحبا").toString("base64url"),
            },
          },
        ],
      },
    });
  assert.equal(raw({ From: "Mona <mona@example.com>" }).text, "مرحبا");
  assert.equal(raw({ From: "a@b.co" }, true).text, "مرحبا & hi");
  assert.equal(raw({ From: "No Reply <no-reply@b.co>" }).automated, true);
  assert.equal(raw({ From: "a@b.co", "List-Unsubscribe": "<x>" }).bulk, true);
  assert.equal(raw({ From: "a@b.co", "Reply-To": "c@d.co" }).replyTo, "c@d.co");
  assert.equal(addressOf('"Bank <help@bank.com>" <evil@x.co>'), "evil@x.co");
});

test("builds a threaded message and blocks header injection", () => {
  const mime = buildMime({
    threadId: "t1",
    to: "mona@example.com\r\nBcc: evil@x.co",
    subject: "Re: مرحبا بكم في اجتماع الفريق الأسبوعي القادم",
    rfcMessageId: "<1@example.com>",
    references: "<0@example.com>",
    body: "Hello ✓ ".repeat(40),
  });
  const [head, body] = mime.split("\r\n\r\n");
  assert.doesNotMatch(head!, /^Bcc:/m);
  assert.match(head!, /^In-Reply-To: <1@example\.com>$/m);
  assert.match(head!, /^References: <0@example\.com> <1@example\.com>$/m);
  const subject = [...head!.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
    .map(match => Buffer.from(match[1]!, "base64").toString("utf8"))
    .join("");
  assert.equal(subject, "Re: مرحبا بكم في اجتماع الفريق الأسبوعي القادم");
  assert.equal(Buffer.from(body!, "base64").toString("utf8"), "Hello ✓ ".repeat(40));
});

test("only an exact command counts as approval", () => {
  assert.deepEqual(parseCommand(" Send K7F2 "), { action: "send", code: "k7f2" });
  assert.equal(parseCommand("send k7f2 but make it shorter"), undefined);
  assert.equal(parseCommand("don't send k7f2"), undefined);
});

test("tools refuse everyone except the owner's direct message", () => {
  const auth = (user_id: string, channel_id: string, authenticator = "slack") => ({
    authenticator,
    principalId: "p",
    principalType: "user" as const,
    attributes: { user_id, channel_id, thread_ts: "1.1" },
  });
  assert.equal(requireOwnerThread(auth(OWNER, "D1")).channel, "D1");
  assert.throws(() => requireOwnerThread(auth("U_OTHER", "D1")));
  assert.throws(() => requireOwnerThread(auth(OWNER, "C1")));
  assert.throws(() => requireOwnerThread(auth(OWNER, "D1", "local-dev")));
  assert.throws(() => requireOwnerThread(null));
});

test("Slack handlers send for the owner only, and never through the model", async t => {
  const { fake, sent } = fakeGmail();
  t.mock.method(realGmail, "hasLaterReply", fake.hasLaterReply);
  t.mock.method(realGmail, "sendReply", fake.sendReply);
  const posts: string[] = [];
  const updates: { blocks: unknown[] }[] = [];
  const ctx = {
    thread: { post: async (text: string) => (posts.push(text), { ts: "2.2" }) },
    slack: { channelId: "D1", threadTs: "1.1", teamId: "T1" },
    host: {
      kv,
      slack: { getClient: async () => ({ chat: { update: async (u: never) => updates.push(u) } }) },
    },
  } as never;
  const { onDirectMessage, onBlockAction } = getSlackChannelOptions(slackChannel)!;
  const message = (userId: string, text: string) =>
    ({ text, teamId: "T1", author: { userId, isBot: false } }) as never;

  const typed = await propose(kv, email("a1"), "Typed");
  assert.equal(await onDirectMessage!(ctx, message("U_OTHER", `send ${typed.code}`)), null);
  assert.equal(sent.length, 0);
  assert.equal(await onDirectMessage!(ctx, message(OWNER, `send ${typed.code}`)), null);
  assert.equal(sent.length, 1);
  assert.ok(await onDirectMessage!(ctx, message(OWNER, "make it shorter")));

  const clicked = await propose(kv, email("a2"), "Clicked");
  const click = (userId: string) =>
    ({
      actionId: "inbox_send",
      value: clicked.code,
      userId,
      channelId: "D1",
      messageTs: "3.3",
      messageBlocks: replyCard(clicked, "Hi"),
    }) as never;
  await onBlockAction!(ctx, click("U_OTHER"));
  assert.equal(sent.length, 1);
  await onBlockAction!(ctx, click(OWNER));
  assert.equal(sent.length, 2);
  assert.ok(!JSON.stringify(updates[0]!.blocks).includes("inbox_send"));
  assert.match(posts.at(-1)!, /^Sent reply/);
});

test("the schedule starts a thread only for new mail in Cairo daytime", async t => {
  assert.equal(cairoHour(new Date("2026-12-29T06:00:00Z")), 8);
  assert.equal(cairoHour(new Date("2026-07-01T05:00:00Z")), 8);

  const { fake } = fakeGmail([email("a1")]);
  t.mock.method(realGmail, "getEmail", fake.getEmail);
  const list = t.mock.method(realGmail, "listUnreadIds", fake.listUnreadIds);
  const posts: string[] = [];
  const received: { auth: { attributes: { user_id: string } } }[] = [];
  const args = {
    host: {
      kv,
      slack: {
        getClient: async () => ({
          conversations: { open: async () => ({ channel: { id: "D1" } }) },
          auth: { test: async () => ({ team_id: "T1" }) },
          chat: {
            postMessage: async ({ text }: { text: string }) => (posts.push(text), { ts: "1.1" }),
          },
        }),
      },
    },
    receive: async (_channel: unknown, input: never) => received.push(input),
    waitUntil: () => undefined,
  } as never;

  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-29T01:00:00Z") });
  await checkInbox.run!(args);
  assert.equal(posts.length, 0);

  t.mock.timers.setTime(new Date("2026-12-29T10:00:00Z").getTime());
  await checkInbox.run!(args);
  assert.equal(posts.length, 1);
  assert.equal(received[0]!.auth.attributes.user_id, OWNER);

  list.mock.mockImplementation(async () => []);
  await checkInbox.run!(args);
  assert.equal(posts.length, 1);

  list.mock.mockImplementation(async () => Promise.reject(new GmailRejected("Token expired.")));
  await checkInbox.run!(args);
  assert.match(posts[1]!, /couldn't check your inbox/);
  assert.equal(received.length, 1);
});
