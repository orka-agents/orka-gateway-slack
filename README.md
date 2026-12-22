# Slack adapter for checked Gateways

This adapter connects one private Slack channel to one ordinary Orka Agent. An approved
person mentions the bot, Orka runs the Agent, and the reply is posted in the same thread.
It runs outside Orka, attaches to a [Bolt](https://docs.slack.dev/tools/bolt-js/) app you
already operate, and speaks
[`orka.gateway.v1`](https://github.com/orka-agents/orka/blob/main/docs/development/gateway-protocol-v1.md)
to a Gateway with `replyGate: Checked`.

**It does not connect a Teammate.** A Teammate inbox is private to its owner, and
[ADR 0091](https://github.com/orka-agents/orka/blob/main/docs/adr/0091-teammates.md) keeps
it out of chat. Nothing here enables that. Do not bind an Agent marked
`orka.ai/teammate-only`, which a checked Gateway refuses, and do not copy inbox content
into the channel's Agent.

The adapter has been tested only against synthetic Slack and Orka servers. Rehearse it in
an isolated channel before inviting a real team.

## Supported modes

| Supported | Not supported |
| --- | --- |
| One workspace, app, bot and private channel per process | Several channels or workspaces, organization-wide installs |
| Text that mentions the bot, in a new or existing thread | Direct messages, public, shared or Slack Connect channels |
| Final, error and interim replies as plain text in the original thread | Broadcasts, edits, reactions, files, blocks and slash commands |
| Bolt over HTTP with request signatures verified | Socket Mode |
| One process per Gateway with its own ledger | Replicas that share a channel or ledger |

Every message needs a mention, including follow-ups in a thread.

## Slack app and permissions

Use an app dedicated to this channel.

| Setting | Value |
| --- | --- |
| Bot event | `app_mention` |
| Bot scopes | `app_mentions:read`, `chat:write`, `groups:read` |
| Request URL | Your public HTTPS address for Bolt, usually ending in `/slack/events` |
| Socket Mode, organization-wide install, token rotation | Off |

`groups:read` lets the adapter read the channel's settings and members. No user token,
history scope or public-channel posting scope is needed. Slack verifies the request URL
when you save it, so Bolt must be running at that point.

## Who approves what

| Decision | Made by | Where |
| --- | --- | --- |
| Install the app with these scopes | Slack workspace administrator | Slack |
| Who may be in the channel | Channel owner | Slack membership and `allowedUserIds`, which must match exactly |
| Who may ask questions | Orka operator | `allowedSenderIds` in the GatewayBinding |
| Which Agent answers, and with which tools | Orka operator | GatewayBinding and Agent |

- `allowedUserIds` lists every human member, without the bot. A member who should only
  read stays in this list but is left out of `allowedSenderIds`.
- Any other member, including another bot, blocks questions and replies.
- Channel membership grants no Orka permission. Nobody can approve a tool call, Task or
  other action from Slack. A message saying "approved" is only text for the Agent.
- An allowed sender can ask the Agent to post anything it can read. Start with no tools
  and add only those whose results the whole channel may see.

## Requirements

- Node 24. The adapter uses only built-in modules. Your host project supplies
  `@slack/bolt` and `@slack/web-api`.
- An Orka controller and CRDs that support `replyGate: Checked`. Upgrade them first,
  because older controllers reject this adapter's capabilities.
- A local persistent disk for the ledger, in a directory that already exists.
- A TLS certificate the Orka controller trusts, valid for `<service>.<namespace>.svc`.
- Two different bearer tokens, one for each direction.

## Configure Orka

Follow the [Gateway guide](https://github.com/orka-agents/orka/blob/main/website/docs/guides/gateways.md)
to create the two Secrets with their labels and annotations. In this example the outbound
Secret must name `https://ops-room-slack.orka-system.svc:8443` as the adapter endpoint.
All IDs below are synthetic.

```yaml
apiVersion: gateway.orka.ai/v1alpha1
kind: GatewayClass
metadata:
  name: checked-chat
spec:
  contractVersion: orka.gateway.v1
  category: chat
  capabilities:
    inboundText: true
    outboundText: true
    threads: true
    senderIdentity: true
    idempotentDelivery: true
    verifiedAudience: true
---
apiVersion: gateway.orka.ai/v1alpha1
kind: Gateway
metadata:
  name: ops-room
  namespace: orka-system
spec:
  gatewayClassName: checked-chat
  replyGate: Checked
  adapter:
    serviceRef:
      name: ops-room-slack
      port: 8443
  inboundAuthRef:
    name: ops-room-inbound
    key: token
  outboundAuthRef:
    name: ops-room-outbound
    key: token
---
apiVersion: gateway.orka.ai/v1alpha1
kind: GatewayBinding
metadata:
  name: ops-room
  namespace: orka-system
spec:
  gatewayRef:
    name: ops-room
  agentRef:
    name: ops-room-assistant
  match:
    accountId: T0EXAMPLE
    contextId: C0EXAMPLE
  senderPolicy:
    mode: allowlist
    allowedSenderIds:
      - U0EXAMPLE1
      - U0EXAMPLE2
  session:
    mode: thread
```

`accountId` is the Slack team ID and `contextId` is the channel ID. With `thread`, everyone
in a Slack thread shares one Session. Use `thread-sender` to separate the Agent's history by
sender, or `ephemeral` for no history between questions. Checked Gateways refuse other modes.

The [checked Gateway guide](https://github.com/orka-agents/orka/blob/main/docs/development/checked-gateway-chat.md)
covers choosing an Agent, access control, migration and rollback.

## Run the adapter

The example assumes that `app.mjs` and `run.mjs` sit beside the `slack` directory.
Your existing `app.mjs` must verify signatures and finish processing before it answers Slack:

```js
import { readFileSync } from 'node:fs';
import bolt from '@slack/bolt';

const readSecret = (path) => readFileSync(path, 'utf8').trim();

export const app = new bolt.App({
  token: readSecret('/run/slack/bot-token'),
  signingSecret: readSecret('/run/slack/signing-secret'),
  processBeforeResponse: true,
});
```

`run.mjs` attaches the adapter and starts both listeners:

```js
import { readFileSync } from 'node:fs';
import slackWebApi from '@slack/web-api';
import { app } from './app.mjs';
import { createSlackChat } from './slack/host.mjs';

const client = new slackWebApi.WebClient(
  readFileSync('/run/slack/bot-token', 'utf8').trim(),
  { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 8000 },
);

const chat = createSlackChat({
  app,
  client,
  teamId: 'T0EXAMPLE',
  appId: 'A0EXAMPLE',
  botUserId: 'U0EXAMPLEBOT',
  channelId: 'C0EXAMPLE',
  allowedUserIds: ['U0EXAMPLE1', 'U0EXAMPLE2'],
  ledgerFile: '/var/lib/orka-slack/ledger.sqlite',
  audienceTimeoutMs: 1200,
  transport: {
    origin: 'https://orka.example.com',
    namespace: 'orka-system',
    gateway: 'ops-room',
    inboundTokenFile: '/run/orka/inbound/token',
    outboundTokenFile: '/run/orka/outbound/token',
    timeoutMs: 1200,
  },
});

await chat.listen({
  port: 8443,
  tls: {
    cert: readFileSync('/run/orka/tls/tls.crt'),
    key: readFileSync('/run/orka/tls/tls.key'),
  },
});
await app.start(3000);

process.once('SIGTERM', async () => {
  await app.stop();
  await chat.close();
});
```

```sh
node run.mjs
```

Port 3000 receives Slack events through your HTTPS ingress. Port 8443 receives deliveries
from Orka, so allow only the Orka controller to reach it. Every route on 8443 requires the
outbound token. Use a `tcpSocket` probe in Kubernetes, not `httpGet`.

### Options

| Option | Notes |
| --- | --- |
| `app` | Your Bolt app. Call `createSlackChat` once per app, before `app.start`. |
| `client` | Web API client with the three options shown. Defaults to `app.client`. The adapter refuses a client with retries on or `rejectRateLimitedCalls` off. |
| `teamId`, `appId`, `channelId` | Exact IDs. The channel must start with `C` or `G`. |
| `botUserId` | The bot's user ID, returned as `user_id` by Slack's `auth.test`. It is not the `B` bot ID. |
| `allowedUserIds` | Exact user IDs, with no wildcards or duplicates |
| `ledgerFile` | Persistent file path |
| `transport` | `origin` is the HTTPS Orka API address without a path. Token paths must be absolute and different. Add `caFile` for a private CA. `transport.timeoutMs` defaults to 1200 ms. |
| `blockedTerms` | Optional, up to 256 terms that must never appear in a reply |
| `audienceTimeoutMs` | Limit for each membership check. Defaults to 1200 ms. |
| `sendTimeoutMs` | Limit for each post. Defaults to 8000 ms. |

- **Slack's deadline.** Slack expects an answer within 3 seconds, and a question needs a
  membership check and then an Orka request. Keep `audienceTimeoutMs` plus
  `transport.timeoutMs` below that.
- **Orka's deadline.** Keep `audienceTimeoutMs` plus `sendTimeoutMs` below Orka's
  15 second delivery timeout.
- **Bolt errors.** Use a dedicated Bolt app with its default error handler so failures propagate to Slack.
- **Receiver checks.** The adapter requires the HTTP receiver to confirm both signature checks and
  `processBeforeResponse`. Socket Mode is unsupported.
- **Changes.** Bearer token and `caFile` changes take effect on the next request. In this
  example, restart for any other change, including the Slack token and TLS files.
- **Local tests.** Use `chat.listen({ loopback: true, port: 0 })` and set
  `transport.allowInsecureLoopback` for an HTTP Orka at `127.0.0.1`. Never deploy with these.

## Go live

1. Create a private channel with only the approved people. Leave the bot out.
2. Create the Orka resources and start the adapter. Confirm that the Gateway and
   GatewayBinding are ready.
3. Save the request URL and event subscription in Slack, then invite the bot.
4. Mention the bot. Expect one reply in the same thread.
5. Add an unapproved test account and ask again. Expect no reply. Remove the account and
   ask a new question.
6. Stop Orka in the test environment and mention the bot. Confirm that your Bolt version
   returns an error to Slack.

Stop at the first unexpected result. To turn the channel off, disable the event
subscription and delete the GatewayBinding. Keep the adapter running until pending
deliveries settle, then remove the bot.

## What is checked

**For each question**, the adapter matches the workspace, app, channel, sender and mention.
It ignores bot posts, edits, messages older than 5 minutes and messages more than 30 seconds
in the future. It then confirms that the channel is private, unshared and has exactly the
approved members.

**For each reply**, it requires Orka's bearer token and `checked-v1` marker, matches the
recorded thread, checks the text and reads the membership again. It then posts once, with
mentions, formatting and link previews off.

Replies are limited to 3,000 UTF-8 bytes. The text check refuses mentions, broadcasts,
likely credentials, home directory paths, tracking or signed links and hidden characters.
These are pattern checks. They can miss a secret or refuse harmless text.

## When a reply does not arrive

The channel may show nothing. Start with the Orka records:

```sh
kubectl -n orka-system get gateways,gatewaybindings
orka gateway events list --gateway ops-room
orka gateway deliveries list --gateway ops-room
```

| What you see | Meaning and action |
| --- | --- |
| No event | The adapter ignored the message, or Orka was unreachable. Check the mention, IDs and exact membership. |
| `Rejected` event | No binding allows this sender or channel |
| `provider denied the delivery` | The marker, text or membership check failed. Fix the cause and ask again. |
| `delivery target is unavailable` | Membership could not be read, or the adapter has no matching route. Check Slack access and the ledger. |
| `provider is unavailable` | Slack rejected the post. Check scopes, bot membership and rate limits. Orka retries. |
| `delivery outcome is unknown` | Slack may still complete the original request. The adapter will not repeat it. Check the thread before requesting another reply. |

A reply withheld because of membership stays withheld after the membership is corrected.
`orka gateway deliveries retry` reuses the same delivery ID, so it cannot force a second post.

## Ledger

Use a dedicated SQLite file in a local directory only the adapter account can write.
The host creates the file with mode `0600`. It refuses a different owner or mode, a
symbolic link or a file with multiple hard links. Use a filesystem that supports POSIX
ownership and permissions. The ledger records each send before
contacting Slack, so a crash or lost response can lose a reply but does not repeat it.

A send timeout leaves the original request in doubt. The host tracks up to 128
outstanding sends and records a late confirmation while the ledger is open. On shutdown
it waits up to one extra second for outstanding sends. Slack can still finish a request
after shutdown. Without a confirmed receipt the original claim stays blocked to prevent
a second post. Keep a finite timeout on the Slack Web API client.

- It accepts sends for 72 hours after a question and keeps records for 30 days.
- It holds up to 100,000 questions and 200,000 deliveries, then refuses new ones.
- Do not edit it, share it between processes or put it on a network drive.
- Restoring an old copy can repeat a post. Settle outstanding deliveries first.
- If it is lost, replies to earlier questions are refused. Stop the adapter and move the
  channel to a new Gateway.

## Change the members

Let pending deliveries settle, then change the Slack membership and `allowedUserIds`
together and restart. Update `allowedSenderIds` if the person may ask questions. The channel
stays silent while the two member lists differ. A new member may see earlier messages, and
existing Sessions keep their history. Use a new channel and Gateway if that is not acceptable.

## Privacy and limits

- Orka stores questions and replies in its database, and the model provider receives them.
  Slack keeps its own copy. Deleting a message in one place does not delete it elsewhere.
- The ledger stores IDs, timestamps and digests, not message text or display names.
- Adapter errors omit message text and tokens. Bolt and your proxies might not, so turn off
  debug and request body logging.
- Someone can join between the membership check and the post. The check also does not cover
  workspace administrators, exports or notification previews.
- Attachments are dropped without notice. Ignored messages and refused replies are silent too.
- The adapter always advertises interim replies. To get only final answers, use an Agent
  whose tool policy does not allow `reply_in_conversation`.

## Test

Install the pinned test dependencies in this directory and run the suite.

```sh
npm ci --ignore-scripts
npm test
```

The tests use synthetic data and loopback servers. They do not contact Slack or Orka, and
passing them does not verify your Slack app, Bolt version or cluster.


The separate `room-loop.mjs` fixture exchanges newline-delimited events and delivery
receipts with the Orka integration test over standard input and output. It uses a
temporary ledger and a simulated Slack client. The host never loads it.
