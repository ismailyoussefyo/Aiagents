import { randomInt } from "node:crypto";
import type { HostKvApi } from "@grok/agent-sdk/kv";
import { GmailRejected, type Email, type Gmail } from "./gmail.js";

const PENDING_KEY = "pending";
const MAX_PER_CHECK = 10;
const CODE_LETTERS = "abcdefghjkmnpqrstuvwxyz";
const CODE_DIGITS = "23456789";

export type SetAsideReason = "newsletter" | "needs_info" | "automated";

export type Proposal = {
  code: string;
  messageId: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  rfcMessageId: string;
  references: string;
  body: string;
  status: "pending" | "sending" | "sent" | "skipped" | "replaced";
};

type EmailRecord =
  | { status: "proposed"; code: string }
  | { status: "set_aside"; reason: SetAsideReason };

export type Action = "send" | "skip";
export type Outcome = { text: string; closed: boolean };

const emailKey = (messageId: string) => `email:${messageId}`;
const proposalKey = (code: string) => `proposal:${code}`;

// host.kv has no compare-and-swap, so changes run one at a time in this
// process. Across processes, decide() also checks the Gmail thread for a reply.
let tail: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = tail.then(work);
  tail = run.catch(() => undefined);
  return run;
}

export async function collectNew(
  kv: HostKvApi,
  gmail: Gmail
): Promise<{ emails: Email[]; remaining: number }> {
  const fresh: string[] = [];
  for (const id of await gmail.listUnreadIds()) {
    if ((await kv.get(emailKey(id))) === undefined) {
      fresh.push(id);
    }
  }
  // Gmail lists newest first. Oldest first stops a busy day starving old mail.
  fresh.reverse();
  const emails: Email[] = [];
  let read = 0;
  for (const id of fresh) {
    if (emails.length === MAX_PER_CHECK) {
      break;
    }
    read++;
    const email = await gmail.getEmail(id);
    if (email.automated || email.replyTo === "") {
      await setAside(kv, id, "automated");
    } else {
      emails.push(email);
    }
  }
  return { emails, remaining: fresh.length - read };
}

export async function setAside(
  kv: HostKvApi,
  messageId: string,
  reason: SetAsideReason
): Promise<void> {
  const record: EmailRecord = { status: "set_aside", reason };
  await kv.put(emailKey(messageId), record);
}

/**
 * A code always maps to one fixed text. A changed reply gets a new code, so an
 * approval can only release the text the owner saw.
 */
export function propose(
  kv: HostKvApi,
  email: Email,
  body: string
): Promise<Proposal> {
  return oneAtATime(async () => {
    const previous = await currentProposal(kv, email.messageId);
    if (previous?.status === "sent" || previous?.status === "sending") {
      throw new Error("A reply to this email was already sent.");
    }
    const proposal: Proposal = {
      code: await unusedCode(kv),
      messageId: email.messageId,
      threadId: email.threadId,
      from: email.from,
      to: email.replyTo,
      subject: /^re:/i.test(email.subject) ? email.subject : `Re: ${email.subject}`,
      rfcMessageId: email.rfcMessageId,
      references: email.references,
      body,
      status: "pending",
    };
    await kv.put(proposalKey(proposal.code), proposal);
    if (previous?.status === "pending") {
      await close(kv, previous, "replaced");
    }
    const record: EmailRecord = { status: "proposed", code: proposal.code };
    await kv.put(emailKey(email.messageId), record);
    await kv.put(PENDING_KEY, [...(await pendingCodes(kv)), proposal.code]);
    return proposal;
  });
}

/** Only the Slack handlers call this, after they check that the owner acted. */
export function decide(
  kv: HostKvApi,
  gmail: Gmail,
  action: Action,
  code: string
): Promise<Outcome> {
  return oneAtATime(async () => {
    const proposal = await getProposal(kv, code);
    if (!proposal) {
      return { text: `I have no reply with the code ${code}.`, closed: false };
    }
    switch (proposal.status) {
      case "sent":
        return { text: `Reply ${code} was already sent.`, closed: true };
      case "skipped":
        return { text: `Reply ${code} was already skipped.`, closed: true };
      case "replaced":
        return {
          text: `Reply ${code} was replaced by a newer version. Use the newer card.`,
          closed: true,
        };
      case "sending":
        return {
          text: `I can't tell whether reply ${code} was sent. Check your Gmail Sent folder.`,
          closed: true,
        };
    }
    if (action === "skip") {
      await close(kv, proposal, "skipped");
      return { text: `Skipped reply ${code}.`, closed: true };
    }
    return send(kv, gmail, proposal);
  });
}

async function send(
  kv: HostKvApi,
  gmail: Gmail,
  proposal: Proposal
): Promise<Outcome> {
  const { code } = proposal;
  try {
    if (await gmail.hasLaterReply(proposal.threadId, proposal.messageId)) {
      await close(kv, proposal, "skipped");
      return {
        text: `I didn't send reply ${code}. That thread already has a newer reply from you.`,
        closed: true,
      };
    }
  } catch (error) {
    return {
      text: `Reply ${code} was not sent. ${messageOf(error)} You can try again.`,
      closed: false,
    };
  }
  await kv.put(proposalKey(code), { ...proposal, status: "sending" });
  try {
    await gmail.sendReply(proposal);
  } catch (error) {
    if (error instanceof GmailRejected) {
      await kv.put(proposalKey(code), proposal);
      return {
        text: `Reply ${code} was not sent. ${error.message} You can try again.`,
        closed: false,
      };
    }
    // A timeout or a server error can follow a successful send. Stay in
    // "sending" so that nothing retries it.
    return {
      text: `Gmail didn't confirm reply ${code}, so it may or may not have been sent. Check your Gmail Sent folder. I won't try again.`,
      closed: true,
    };
  }
  await close(kv, proposal, "sent");
  return { text: `Sent reply ${code} to ${proposal.to}.`, closed: true };
}

export async function listPending(kv: HostKvApi): Promise<Proposal[]> {
  const proposals = await Promise.all(
    (await pendingCodes(kv)).map(code => getProposal(kv, code))
  );
  return proposals.filter(proposal => proposal?.status === "pending") as Proposal[];
}

/** The reply text is dropped once it is no longer needed. */
async function close(
  kv: HostKvApi,
  proposal: Proposal,
  status: "sent" | "skipped" | "replaced"
): Promise<void> {
  await kv.put(proposalKey(proposal.code), { ...proposal, body: "", status });
  await kv.put(
    PENDING_KEY,
    (await pendingCodes(kv)).filter(code => code !== proposal.code)
  );
}

async function currentProposal(kv: HostKvApi, messageId: string) {
  const record = (await kv.get(emailKey(messageId))) as EmailRecord | undefined;
  return record?.status === "proposed" ? getProposal(kv, record.code) : undefined;
}

async function getProposal(kv: HostKvApi, code: string) {
  return (await kv.get(proposalKey(code))) as Proposal | undefined;
}

async function pendingCodes(kv: HostKvApi): Promise<string[]> {
  return ((await kv.get(PENDING_KEY)) as string[] | undefined) ?? [];
}

async function unusedCode(kv: HostKvApi): Promise<string> {
  const pick = (set: string) => set[randomInt(set.length)];
  for (;;) {
    const code =
      pick(CODE_LETTERS) + pick(CODE_DIGITS) + pick(CODE_LETTERS) + pick(CODE_DIGITS);
    if ((await getProposal(kv, code)) === undefined) {
      return code;
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
