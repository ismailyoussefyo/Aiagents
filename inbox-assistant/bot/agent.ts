import { defineAgent } from "@grok/agent-sdk";

export default defineAgent({
  name: "inbox-assistant",
  description:
    "Drafts English replies to new Gmail messages and sends them after the owner approves in Slack.",
  model: {
    id: "grok-4.7",
    params: [
      { id: "reasoning_effort", value: "high" },
      { id: "fast", value: "true" },
    ],
  },
  // Turns read untrusted email. With no shell or file tools, an injected
  // prompt cannot reach the Gmail credentials in the process environment.
  tools: [],
  hosting: {
    egressDomains: ["gmail.googleapis.com", "oauth2.googleapis.com"],
    secretNames: [
      "GMAIL_CLIENT_ID",
      "GMAIL_CLIENT_SECRET",
      "GMAIL_REFRESH_TOKEN",
      "OWNER_SLACK_USER_ID",
    ],
  },
});
