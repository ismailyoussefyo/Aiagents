# inbox-assistant

Checks Gmail every hour from 8 AM to 8 PM Cairo time, drafts English replies,
and shows each one to you in a Slack direct message. It sends a reply only
after you click **Send** or type `send <code>`.

## How approval works

- The model has no tool that sends email. Only the Slack handlers in
  `bot/channels/slack.ts` can send, and only when the owner acts.
- Each code belongs to one fixed text. A changed reply gets a new code.
- Before sending, the agent checks the Gmail thread. If you already replied
  there, it doesn't send.
- If Gmail doesn't confirm a send, the agent never retries it. It asks you to
  check your Sent folder.

It looks at unread inbox mail from the last two days, at most 10 emails per
check. It leaves out spam, the Promotions tab and no-reply senders. Replies go
to the sender only, not to people in Cc.

## Set up

### 1. Gmail access

1. In [Google Cloud Console](https://console.cloud.google.com/), create a
   project and enable the **Gmail API**.
2. Configure the OAuth consent screen with your own Google account. Set the
   publishing status to **In production**. In **Testing**, Google expires the
   refresh token after 7 days. Google shows an "unverified app" warning, which
   is expected for a personal app.
3. Create an OAuth client of type **Web application**. Add this redirect URI:
   `https://developers.google.com/oauthplayground`
4. Open the [OAuth Playground](https://developers.google.com/oauthplayground/).
   In its settings, select **Use your own OAuth credentials** and enter the
   client ID and secret.
5. Authorize these two scopes with the Gmail account to manage:

   ```text
   https://www.googleapis.com/auth/gmail.readonly
   https://www.googleapis.com/auth/gmail.send
   ```

6. Select **Exchange authorization code for tokens** and copy the refresh token.

### 2. Slack

After the first deploy, open the agent in
[Deployed Agents](https://cursor.com/dashboard/deployed-agents) and add Slack
from **Integrations**. In Slack, open your profile and copy your member ID. It
starts with `U`.

### 3. Secrets

Set these on the deployment. Never commit them.

| Name | Value |
| --- | --- |
| `GMAIL_CLIENT_ID` | OAuth client ID |
| `GMAIL_CLIENT_SECRET` | OAuth client secret |
| `GMAIL_REFRESH_TOKEN` | Refresh token |
| `OWNER_SLACK_USER_ID` | Your Slack member ID |

```bash
npx @grok/agent-sdk login
npx @grok/agent-sdk secret set inbox-assistant GMAIL_CLIENT_ID GMAIL_CLIENT_SECRET GMAIL_REFRESH_TOKEN OWNER_SLACK_USER_ID
```

A deployed agent is visible to its team by default, and its sessions contain
email text. Check who has access in Deployed Agents.

## Develop

```bash
npm install
npm run check
npm test
npx @grok/agent-sdk validate --dir .
npx @grok/agent-sdk eval --dir .   # needs a login
```

The tools only work in the owner's Slack direct message, so they refuse calls
from the playground.
