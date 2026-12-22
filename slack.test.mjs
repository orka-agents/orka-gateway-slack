import assert from "node:assert/strict";
import { test } from "node:test";

import { createSlackAdapter, registerSlack } from "./slack.mjs";

const NOW = Date.parse("2026-01-15T12:00:00.000Z");
const TEAM = "T0SYNTH";
const APP = "A0SYNTH";
const BOT = "U0BOT";
const CHANNEL = "C0ROOM";
const ALICE = "U0ALICE";
const BLAKE = "U0BLAKE";
const OUTSIDER = "U0OTHER";

const timestampAt = (offsetSeconds, micros = "000123") =>
  `${NOW / 1000 + offsetSeconds}.${micros}`;

const TS = timestampAt(-10);
const ROOT_TS = timestampAt(-86400);

const envelope = (event = {}, body = {}) => ({
  type: "event_callback",
  team_id: TEAM,
  api_app_id: APP,
  event_id: "Ev0SYNTH",
  is_ext_shared_channel: false,
  authorizations: [{ team_id: TEAM, user_id: BOT, is_bot: true }],
  event: {
    type: "app_mention",
    team: TEAM,
    channel: CHANNEL,
    user: ALICE,
    ts: TS,
    text: `<@${BOT}> check the build`,
    ...event,
  },
  ...body,
});

const room = (overrides = {}) => ({
  id: CHANNEL,
  is_private: true,
  is_im: false,
  is_mpim: false,
  is_archived: false,
  is_shared: false,
  is_ext_shared: false,
  is_org_shared: false,
  is_pending_ext_shared: false,
  shared_team_ids: [TEAM],
  pending_shared: [],
  ...overrides,
});

const postedReply = (request, overrides = {}) => ({
  ok: true,
  channel: request.channel,
  ts: timestampAt(5),
  message: { thread_ts: request.thread_ts },
  ...overrides,
});

const fakeClient = ({
  info = async () => ({ ok: true, channel: room() }),
  members = async () => ({ ok: true, members: [ALICE, BLAKE, BOT] }),
  postMessage = async (request) => postedReply(request),
  ...rest
} = {}) => {
  const calls = { info: [], members: [], postMessage: [] };
  const recorded = (name, implementation) => async (request) => {
    calls[name].push(request);
    return implementation(request);
  };
  return {
    calls,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    conversations: {
      info: recorded("info", info),
      members: recorded("members", members),
    },
    chat: { postMessage: recorded("postMessage", postMessage) },
    ...rest,
  };
};

const createAdapter = (client = fakeClient(), overrides = {}) =>
  createSlackAdapter({
    teamId: TEAM,
    appId: APP,
    botUserId: BOT,
    channelId: CHANNEL,
    allowedUserIds: [ALICE, BLAKE],
    client,
    ...overrides,
  });

const storedRoute = (event) => {
  const { text, ...route } = JSON.parse(JSON.stringify(event));
  assert.equal(typeof text, "string");
  return route;
};

const routeFor = (adapter, event) =>
  storedRoute(adapter.normalize(envelope(event), NOW));

const deliveryFor = (route, overrides = {}) => ({
  protocolVersion: "orka.gateway.v1",
  deliveryId: "gdl-synthetic",
  idempotencyId: "gdl-synthetic",
  originatingEventId: "gev-synthetic",
  kind: "final",
  accountId: route.accountId,
  contextId: route.contextId,
  threadId: route.threadId,
  replyTarget: route.replyTarget,
  text: "The build passed.",
  ...overrides,
});

test("normalizes an approved mention into a frozen envelope", () => {
  const event = createAdapter().normalize(envelope(), NOW);
  assert.deepEqual(Object.keys(event).sort(), [
    "accountId",
    "contextId",
    "eventType",
    "externalEventId",
    "occurredAt",
    "protocolVersion",
    "replyTarget",
    "sender",
    "text",
    "threadId",
  ]);
  assert.equal(event.protocolVersion, "orka.gateway.v1");
  assert.equal(event.eventType, "text");
  assert.equal(event.accountId, TEAM);
  assert.equal(event.contextId, CHANNEL);
  assert.equal(event.threadId, TS);
  assert.deepEqual(event.sender, { id: ALICE });
  assert.equal(event.text, "check the build");
  assert.equal(event.occurredAt, "2026-01-15T11:59:50.000Z");
  assert.match(event.externalEventId, /^[0-9a-f]{64}$/);
  assert.match(event.replyTarget, /^[0-9a-f]{64}$/);
  assert.notEqual(event.externalEventId, event.replyTarget);
  assert.ok(Object.isFrozen(event));
  assert.ok(Object.isFrozen(event.sender));
});

test("derives stable identifiers per message", () => {
  const adapter = createAdapter();
  const first = adapter.normalize(envelope(), NOW);
  const redelivered = adapter.normalize(
    envelope({}, { event_id: "Ev0RETRY" }),
    NOW + 1000,
  );
  const next = adapter.normalize(envelope({ ts: timestampAt(-9) }), NOW);
  assert.deepEqual(redelivered, first);
  assert.notEqual(next.externalEventId, first.externalEventId);
  assert.notEqual(next.replyTarget, first.replyTarget);
});

test("keeps a reply in its existing thread", () => {
  const event = createAdapter().normalize(
    envelope({ thread_ts: ROOT_TS }),
    NOW,
  );
  assert.equal(event.threadId, ROOT_TS);
});

test("strips only the bot mention and decodes Slack entities once", () => {
  const event = createAdapter().normalize(
    envelope({
      text: `<@${BOT}|orka> ask <@${BLAKE}> if a &lt; b &amp;amp; c <@${BOT}>`,
    }),
    NOW,
  );
  assert.equal(event.text, `ask <@${BLAKE}> if a < b &amp; c`);
});

const rejectedEnvelopes = {
  "missing input": undefined,
  "missing event": { ...envelope(), event: undefined },
  "wrong envelope type": envelope({}, { type: "url_verification" }),
  "wrong tenant": envelope({}, { team_id: "T0OTHER" }),
  "wrong app": envelope({}, { api_app_id: "A0OTHER" }),
  "wrong context tenant": envelope({}, { context_team_id: "T0OTHER" }),
  "externally shared channel": envelope({}, { is_ext_shared_channel: true }),
  "another bot authorization": envelope(
    {},
    { authorizations: [{ team_id: TEAM, user_id: "U0BOT2", is_bot: true }] },
  ),
  "ordinary message event": envelope({ type: "message" }),
  "wrong channel": envelope({ channel: "C0OTHER" }),
  "public channel type": envelope({ channel_type: "channel" }),
  "unknown actor": envelope({ user: OUTSIDER }),
  "missing actor": envelope({ user: undefined }),
  "the bot itself": envelope({ user: BOT }),
  "wrong event tenant": envelope({ team: "T0OTHER" }),
  "wrong user tenant": envelope({ user_team: "T0OTHER" }),
  "wrong source tenant": envelope({ source_team: "T0OTHER" }),
  "bot message": envelope({ bot_id: "B0SYNTH" }),
  "app-authored message": envelope({ app_id: "A0OTHER" }),
  "message subtype": envelope({ subtype: "message_changed" }),
  "edited message": envelope({ edited: { user: ALICE, ts: TS } }),
  "malformed timestamp": envelope({ ts: "yesterday" }),
  "malformed thread": envelope({ thread_ts: "root" }),
  "missing mention": envelope({ text: "check the build" }),
  "different mention": envelope({ text: `<@${BLAKE}> check the build` }),
  "escaped mention": envelope({ text: `&lt;@${BOT}&gt; check the build` }),
  "empty request": envelope({ text: ` <@${BOT}> ` }),
  "missing text": envelope({ text: undefined }),
  "unsafe control": envelope({ text: `<@${BOT}> a\u0000b` }),
  "unpaired surrogate": envelope({ text: `<@${BOT}> \ud800` }),
  "oversized text": envelope({
    text: `<@${BOT}> ${"é".repeat(32 * 1024)}x`,
  }),
};

for (const [name, input] of Object.entries(rejectedEnvelopes)) {
  test(`rejects ${name}`, () => {
    assert.equal(createAdapter().normalize(input, NOW), null);
  });
}

test("enforces the freshness window at both edges", () => {
  const adapter = createAdapter();
  const accepted = (offset, micros) =>
    adapter.normalize(envelope({ ts: timestampAt(offset, micros) }), NOW) !==
    null;
  assert.equal(accepted(-300, "000000"), true);
  assert.equal(accepted(-301, "999000"), false);
  assert.equal(accepted(30, "000000"), true);
  assert.equal(accepted(30, "001000"), false);
  assert.equal(adapter.normalize(envelope(), Number.NaN), null);
});

test("accepts the exact membership across every page", async () => {
  const pages = {
    "": { members: [ALICE], next_cursor: "page-2" },
    "page-2": { members: [], next_cursor: "page-3" },
    "page-3": { members: [BOT, BLAKE], next_cursor: "" },
  };
  const client = fakeClient({
    members: async ({ cursor = "" }) => ({
      ok: true,
      members: pages[cursor].members,
      response_metadata: { next_cursor: pages[cursor].next_cursor },
    }),
  });
  const adapter = createAdapter(client);
  assert.equal(await adapter.audience(routeFor(adapter)), true);
  assert.deepEqual(
    client.calls.members.map(({ channel, cursor }) => [channel, cursor]),
    [
      [CHANNEL, undefined],
      [CHANNEL, "page-2"],
      [CHANNEL, "page-3"],
    ],
  );
  assert.deepEqual(client.calls.info, [{ channel: CHANNEL }]);
});

test("reads the room again for every audience check", async () => {
  let members = [ALICE, BLAKE, BOT];
  const client = fakeClient({ members: async () => ({ ok: true, members }) });
  const adapter = createAdapter(client);
  const route = routeFor(adapter);
  assert.equal(await adapter.audience(route), true);
  members = [ALICE, BLAKE, BOT, OUTSIDER];
  assert.equal(await adapter.audience(route), false);
  assert.equal(client.calls.info.length, 2);
});

const rejectedMemberships = {
  "an extra member": [ALICE, BLAKE, BOT, OUTSIDER],
  "a missing participant": [ALICE, BOT],
  "a missing bot": [ALICE, BLAKE],
  "a duplicate hiding an absence": [ALICE, ALICE, BOT],
  "no members": [],
};

for (const [name, members] of Object.entries(rejectedMemberships)) {
  test(`denies an audience with ${name}`, async () => {
    const adapter = createAdapter(
      fakeClient({ members: async () => ({ ok: true, members }) }),
    );
    assert.equal(await adapter.audience(routeFor(adapter)), false);
  });
}

test("denies an extra member found on a later page", async () => {
  const adapter = createAdapter(
    fakeClient({
      members: async ({ cursor }) =>
        cursor
          ? { ok: true, members: [OUTSIDER] }
          : {
              ok: true,
              members: [ALICE, BLAKE, BOT],
              response_metadata: { next_cursor: "page-2" },
            },
    }),
  );
  assert.equal(await adapter.audience(routeFor(adapter)), false);
});

const rejectedRooms = {
  "another room": { id: "C0OTHER" },
  "a public room": { is_private: false },
  "a direct message": { is_im: true },
  "a group direct message": { is_mpim: true },
  "an archived room": { is_archived: true },
  "a shared room": { is_shared: true },
  "an externally shared room": { is_ext_shared: true },
  "an organization-shared room": { is_org_shared: true },
  "a pending shared room": { is_pending_ext_shared: true },
  "an unknown sharing state": { is_ext_shared: undefined },
  "another shared tenant": { shared_team_ids: [TEAM, "T0OTHER"] },
  "a pending tenant": { pending_connected_team_ids: ["T0OTHER"] },
  "another context tenant": { context_team_id: "T0OTHER" },
};

for (const [name, overrides] of Object.entries(rejectedRooms)) {
  test(`denies ${name} without listing members`, async () => {
    const client = fakeClient({
      info: async () => ({ ok: true, channel: room(overrides) }),
    });
    const adapter = createAdapter(client);
    assert.equal(await adapter.audience(routeFor(adapter)), false);
    assert.equal(client.calls.members.length, 0);
  });
}

const unknownAudiences = {
  "room lookup fails": {
    info: async () => {
      throw new Error("synthetic provider detail");
    },
  },
  "room lookup is not ok": { info: async () => ({ ok: false }) },
  "room is missing": { info: async () => ({ ok: true }) },
  "member lookup fails": {
    members: async () => {
      throw new Error("synthetic provider detail");
    },
  },
  "member lookup is not ok": {
    members: async () => ({ ok: false, members: [ALICE, BLAKE, BOT] }),
  },
  "members are malformed": { members: async () => ({ ok: true }) },
  "cursor is malformed": {
    members: async () => ({
      ok: true,
      members: [ALICE, BLAKE, BOT],
      response_metadata: { next_cursor: 7 },
    }),
  },
  "cursor repeats": {
    members: async () => ({
      ok: true,
      members: [ALICE, BLAKE, BOT],
      response_metadata: { next_cursor: "loop" },
    }),
  },
};

for (const [name, methods] of Object.entries(unknownAudiences)) {
  test(`throws a safe audience error when ${name}`, async () => {
    const adapter = createAdapter(fakeClient(methods));
    await assert.rejects(adapter.audience(routeFor(adapter)), (error) => {
      assert.equal(error.message, "slack_audience_unknown");
      assert.equal(error.cause, undefined);
      return true;
    });
  });
}

test("bounds membership pagination", async () => {
  let page = 0;
  const client = fakeClient({
    members: async () => {
      page += 1;
      return {
        ok: true,
        members: [],
        response_metadata: { next_cursor: `page-${page}` },
      };
    },
  });
  const adapter = createAdapter(client);
  await assert.rejects(
    adapter.audience(routeFor(adapter)),
    /^Error: slack_audience_unknown$/,
  );
  assert.equal(client.calls.members.length, 100);
});

const alteredRoutes = {
  "another account": { accountId: "T0OTHER" },
  "another room": { contextId: "C0OTHER" },
  "another thread": { threadId: ROOT_TS },
  "another approved sender": { sender: { id: BLAKE } },
  "an unknown sender": { sender: { id: OUTSIDER } },
  "another event": { externalEventId: "0".repeat(64) },
  "another reply target": { replyTarget: "0".repeat(64) },
  "another protocol": { protocolVersion: "orka.gateway.v2" },
  "another event type": { eventType: "delegatedText" },
};

for (const [name, overrides] of Object.entries(alteredRoutes)) {
  test(`refuses a stored route with ${name}`, async () => {
    const client = fakeClient();
    const adapter = createAdapter(client);
    const route = { ...routeFor(adapter), ...overrides };
    assert.equal(await adapter.audience(route), false);
    await assert.rejects(adapter.send(route, deliveryFor(route)), {
      message: "slack_route_rejected",
      definitelyNotSent: true,
    });
    assert.deepEqual(client.calls, { info: [], members: [], postMessage: [] });
  });
}

test("posts inert plain text only to the original thread", async () => {
  const client = fakeClient();
  const adapter = createAdapter(client);
  const route = routeFor(adapter, { thread_ts: ROOT_TS });
  const id = await adapter.send(
    route,
    deliveryFor(route, { text: `<!channel> <@${ALICE}> a & b` }),
  );
  assert.equal(id, timestampAt(5));
  assert.deepEqual(client.calls.postMessage, [
    {
      channel: CHANNEL,
      thread_ts: ROOT_TS,
      reply_broadcast: false,
      text: `&lt;!channel&gt; &lt;@${ALICE}&gt; a &amp; b`,
      mrkdwn: false,
      parse: "none",
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
    },
  ]);
});

const confirmedThreads = {
  "a new thread": { event: {}, threadId: TS },
  "an existing thread": { event: { thread_ts: ROOT_TS }, threadId: ROOT_TS },
};

for (const [name, { event, threadId }] of Object.entries(confirmedThreads)) {
  test(`confirms a reply that Slack reports in ${name}`, async () => {
    const client = fakeClient({
      postMessage: async (request) =>
        postedReply(request, { message: { thread_ts: threadId } }),
    });
    const adapter = createAdapter(client);
    const route = routeFor(adapter, event);
    assert.equal(
      await adapter.send(route, deliveryFor(route)),
      timestampAt(5),
    );
    assert.equal(client.calls.postMessage.length, 1);
    assert.equal(client.calls.postMessage[0].thread_ts, threadId);
  });
}

for (const field of ["accountId", "contextId", "threadId", "replyTarget"]) {
  test(`refuses a delivery with a different or missing ${field}`, async () => {
    const client = fakeClient();
    const adapter = createAdapter(client);
    const route = routeFor(adapter);
    for (const value of ["other", undefined]) {
      await assert.rejects(
        adapter.send(route, deliveryFor(route, { [field]: value })),
        { message: "slack_route_rejected", definitelyNotSent: true },
      );
    }
    assert.equal(client.calls.postMessage.length, 0);
  });
}

const rejectedDeliveries = {
  "missing text": { text: undefined },
  "blank text": { text: " \n" },
  "unsafe text": { text: "a\u0000b" },
  "text Slack would truncate": { text: "x".repeat(40001) },
  "text that grows past the limit when escaped": { text: "&".repeat(8001) },
  "oversized interim text": { kind: "message", text: "x".repeat(16385) },
};

for (const [name, overrides] of Object.entries(rejectedDeliveries)) {
  test(`refuses ${name} before sending`, async () => {
    const client = fakeClient();
    const adapter = createAdapter(client);
    const route = routeFor(adapter);
    await assert.rejects(adapter.send(route, deliveryFor(route, overrides)), {
      message: "slack_text_rejected",
      definitelyNotSent: true,
    });
    assert.equal(client.calls.postMessage.length, 0);
  });
}

const providerError = (fields) =>
  Object.assign(new Error("synthetic provider detail"), fields);

const thrownRejections = {
  "a platform rejection": providerError({
    code: "slack_webapi_platform_error",
    data: { ok: false, error: "not_in_channel" },
  }),
  "a rate limit": providerError({ code: "slack_webapi_rate_limited_error" }),
};

for (const [name, thrown] of Object.entries(thrownRejections)) {
  test(`marks ${name} as definitely not sent`, async () => {
    const client = fakeClient({
      postMessage: async () => {
        throw thrown;
      },
    });
    const adapter = createAdapter(client);
    const route = routeFor(adapter);
    await assert.rejects(adapter.send(route, deliveryFor(route)), {
      message: "slack_send_rejected",
      definitelyNotSent: true,
    });
    assert.equal(client.calls.postMessage.length, 1);
  });
}

const ambiguousSends = {
  "a transport failure": async () => {
    throw providerError({ code: "slack_webapi_request_error" });
  },
  "an HTTP failure": async () => {
    throw providerError({ code: "slack_webapi_http_error", statusCode: 503 });
  },
  "an internal platform failure": async () => {
    throw providerError({
      code: "slack_webapi_platform_error",
      data: { ok: false, error: "internal_error" },
    });
  },
  "an unrecognized error": async () => {
    throw providerError({ data: { error: "not_in_channel" } });
  },
  "an empty response": async () => undefined,
  "a missing message identifier": async (request) =>
    postedReply(request, { ts: undefined }),
  "a malformed message identifier": async (request) =>
    postedReply(request, { ts: "posted" }),
  "a missing response channel": async (request) =>
    postedReply(request, { channel: undefined }),
  "another response channel": async (request) =>
    postedReply(request, { channel: "C0OTHER" }),
  "a missing response message": async (request) =>
    postedReply(request, { message: undefined }),
  "a null response message": async (request) =>
    postedReply(request, { message: null }),
  "a missing response thread": async (request) =>
    postedReply(request, { message: {} }),
  "a null response thread": async (request) =>
    postedReply(request, { message: { thread_ts: null } }),
  "a non-string response thread": async (request) =>
    postedReply(request, { message: { thread_ts: Number(request.thread_ts) } }),
  "a response thread outside the message": async (request) =>
    postedReply(request, { message: {}, thread_ts: request.thread_ts }),
  "another response thread": async (request) =>
    postedReply(request, { message: { thread_ts: ROOT_TS } }),
};

for (const [name, postMessage] of Object.entries(ambiguousSends)) {
  test(`leaves ${name} ambiguous without retrying`, async () => {
    const client = fakeClient({ postMessage });
    const adapter = createAdapter(client);
    const route = routeFor(adapter);
    await assert.rejects(adapter.send(route, deliveryFor(route)), (error) => {
      assert.equal(error.message, "slack_send_unknown");
      assert.equal("definitelyNotSent" in error, false);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(client.calls.postMessage.length, 1);
  });
}

const invalidConfigurations = {
  "a malformed team": { teamId: "team" },
  "a malformed app": { appId: "" },
  "a malformed bot": { botUserId: "bot" },
  "a direct message channel": { channelId: "D0DIRECT" },
  "no participants": { allowedUserIds: [] },
  "a wildcard participant": { allowedUserIds: ["*"] },
  "duplicate participants": { allowedUserIds: [ALICE, ALICE] },
  "the bot as a participant": { allowedUserIds: [ALICE, BOT] },
  "no client": { client: undefined },
  "a client with implicit retry behavior": { client: fakeClient({ retryConfig: undefined }) },
  "a client with automatic rate limit retries": { client: fakeClient({ rejectRateLimitedCalls: false }) },
  "a retrying client": { client: fakeClient({ retryConfig: { retries: 10 } }) },
};

for (const [name, overrides] of Object.entries(invalidConfigurations)) {
  test(`refuses configuration with ${name}`, () => {
    assert.throws(() => createAdapter(fakeClient(), overrides), TypeError);
  });
}

test("accepts a client with retries disabled", () => {
  assert.ok(createAdapter(fakeClient({ retryConfig: { retries: 0 } })));
});

test("does not widen access when the caller mutates its allowlist", () => {
  const allowedUserIds = [ALICE, BLAKE];
  const adapter = createAdapter(fakeClient(), { allowedUserIds });
  allowedUserIds.push(OUTSIDER);
  assert.equal(adapter.normalize(envelope({ user: OUTSIDER }), NOW), null);
});

test("binds only app mentions and hides ingest failures", async () => {
  const listeners = new Map();
  const app = { event: (name, listener) => listeners.set(name, listener) };
  const received = [];
  registerSlack(app, async (body) => {
    received.push(body);
    if (body.event_id === "Ev0FAIL") {
      throw new Error("synthetic private detail");
    }
  });
  assert.deepEqual([...listeners.keys()], ["app_mention"]);
  const listener = listeners.get("app_mention");
  const body = envelope();
  await listener({ body, event: body.event });
  assert.equal(received[0], body);
  await assert.rejects(
    listener({ body: envelope({}, { event_id: "Ev0FAIL" }) }),
    (error) => {
      assert.equal(error.message, "slack_ingest_failed");
      assert.equal(error.cause, undefined);
      return true;
    },
  );
});

test("refuses an invalid registration", () => {
  assert.throws(() => registerSlack({}, () => {}), TypeError);
  assert.throws(() => registerSlack({ event: () => {} }, undefined), TypeError);
});
