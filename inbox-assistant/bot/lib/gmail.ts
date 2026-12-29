const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TIMEOUT_MS = 20_000;
const MAX_TEXT = 8_000;

export type Email = {
  messageId: string;
  threadId: string;
  from: string;
  replyTo: string;
  subject: string;
  receivedAt: string;
  rfcMessageId: string;
  references: string;
  bulk: boolean;
  automated: boolean;
  text: string;
  truncated: boolean;
};

export type OutgoingReply = {
  threadId: string;
  to: string;
  subject: string;
  rfcMessageId: string;
  references: string;
  body: string;
};

export type Gmail = {
  listUnreadIds(): Promise<string[]>;
  getEmail(messageId: string): Promise<Email>;
  hasLaterReply(threadId: string, messageId: string): Promise<boolean>;
  sendReply(reply: OutgoingReply): Promise<void>;
};

/** Google refused the request, so it had no effect. */
export class GmailRejected extends Error {}

type Header = { name: string; value: string };
type Part = {
  mimeType?: string;
  headers?: Header[];
  body?: { data?: string };
  parts?: Part[];
};
type RawMessage = {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate: string;
  payload?: Part;
};

let cachedToken: { value: string; expiresAt: number } | undefined;

// Hosted secrets arrive after modules load, so read them per call.
function secret(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new GmailRejected(`${name} is not set.`);
  }
  return value;
}

async function accessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.value;
  }
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({
      client_id: secret("GMAIL_CLIENT_ID"),
      client_secret: secret("GMAIL_CLIENT_SECRET"),
      refresh_token: secret("GMAIL_REFRESH_TOKEN"),
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new GmailRejected(
      `Google sign-in failed (HTTP ${response.status}). The refresh token may have expired.`
    );
  }
  const data = (await response.json()) as {
    access_token: string;
    expires_in: number;
  };
  cachedToken = {
    value: data.access_token,
    expiresAt: Date.now() + (data.expires_in - 60) * 1000,
  };
  return cachedToken.value;
}

async function call<T>(path: string, body?: object): Promise<T> {
  let token: string;
  try {
    token = await accessToken();
  } catch (error) {
    throw error instanceof GmailRejected
      ? error
      : new GmailRejected("Could not reach Google sign-in.");
  }
  const response = await fetch(`${API}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${token}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status >= 400 && response.status < 500) {
    if (response.status === 401) {
      cachedToken = undefined;
    }
    throw new GmailRejected(`Gmail refused the request (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    throw new Error(`Gmail failed (HTTP ${response.status}).`);
  }
  return (await response.json()) as T;
}

export const gmail: Gmail = {
  async listUnreadIds() {
    const query = new URLSearchParams({
      // in:inbox leaves out spam. The two-day window keeps an old backlog out.
      q: "in:inbox is:unread -from:me -category:promotions newer_than:2d",
      maxResults: "100",
    });
    const data = await call<{ messages?: { id: string }[] }>(
      `/messages?${query}`
    );
    return (data.messages ?? []).map(message => message.id);
  },

  async getEmail(messageId) {
    return parseEmail(
      await call<RawMessage>(
        `/messages/${encodeURIComponent(messageId)}?format=full`
      )
    );
  },

  async hasLaterReply(threadId, messageId) {
    const thread = await call<{ messages?: RawMessage[] }>(
      `/threads/${encodeURIComponent(threadId)}?format=minimal`
    );
    const messages = thread.messages ?? [];
    const original = messages.find(message => message.id === messageId);
    return messages.some(
      message =>
        message.labelIds?.includes("SENT") &&
        Number(message.internalDate) > Number(original?.internalDate ?? 0)
    );
  },

  async sendReply(reply) {
    await call("/messages/send", {
      threadId: reply.threadId,
      raw: Buffer.from(buildMime(reply)).toString("base64url"),
    });
  },
};

export function parseEmail(message: RawMessage): Email {
  const payload = message.payload ?? {};
  const header = (name: string) =>
    payload.headers?.find(h => h.name.toLowerCase() === name)?.value ?? "";
  const from = header("from");
  const autoSubmitted = header("auto-submitted").toLowerCase();
  const text = bodyText(payload).trim();
  return {
    messageId: message.id,
    threadId: message.threadId,
    from,
    replyTo: addressOf(header("reply-to")) || addressOf(from),
    subject: header("subject"),
    receivedAt: new Date(Number(message.internalDate)).toISOString(),
    rfcMessageId: header("message-id"),
    references: header("references"),
    bulk:
      header("list-unsubscribe") !== "" ||
      /bulk|list/i.test(header("precedence")),
    automated:
      (autoSubmitted !== "" && autoSubmitted !== "no") ||
      /^(no|do-?not)[-_.]?reply|^mailer-daemon@/i.test(
        addressOf(header("reply-to")) || addressOf(from)
      ),
    text: text.slice(0, MAX_TEXT),
    truncated: text.length > MAX_TEXT,
  };
}

/** Quoted display names are dropped first: they can hold a fake address. */
export function addressOf(value: string): string {
  const unquoted = value.replace(/"(?:\\.|[^"\\])*"/g, "");
  const match =
    /<([^<>\s,]+@[^<>\s,]+)>/.exec(unquoted) ??
    /([^<>\s,;]+@[^<>\s,;]+)/.exec(unquoted);
  return match?.[1] ?? "";
}

function bodyText(payload: Part): string {
  const plain = findPart(payload, "text/plain");
  if (plain) {
    return plain;
  }
  return findPart(payload, "text/html")
    .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n");
}

function findPart(part: Part, mimeType: string): string {
  if (part.mimeType === mimeType && part.body?.data) {
    return Buffer.from(part.body.data, "base64url").toString("utf8");
  }
  for (const child of part.parts ?? []) {
    const found = findPart(child, mimeType);
    if (found) {
      return found;
    }
  }
  return "";
}

export function buildMime(reply: OutgoingReply): string {
  const clean = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
  const headers = [`To: ${clean(reply.to)}`, `Subject: ${encodeHeader(clean(reply.subject))}`];
  if (reply.rfcMessageId) {
    headers.push(
      `In-Reply-To: ${clean(reply.rfcMessageId)}`,
      `References: ${clean(`${reply.references} ${reply.rfcMessageId}`)}`
    );
  }
  headers.push(
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64"
  );
  const body = Buffer.from(reply.body, "utf8")
    .toString("base64")
    .replace(/.{76}(?=.)/g, "$&\r\n");
  return `${headers.join("\r\n")}\r\n\r\n${body}\r\n`;
}

/** RFC 2047, so that Arabic and other non-ASCII subjects survive. */
function encodeHeader(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) {
    return value;
  }
  const words: string[] = [];
  let chunk = "";
  for (const character of value) {
    if (Buffer.byteLength(chunk + character) > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  words.push(chunk);
  return words
    .map(word => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`)
    .join("\r\n ");
}
