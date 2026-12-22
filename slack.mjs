import { createHash } from "node:crypto";

const PROTOCOL_VERSION = "orka.gateway.v1";
const EVENT_TYPE = "text";
const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_FUTURE_MS = 30 * 1000;
const MAX_TEXT_BYTES = 64 * 1024;
const MAX_INTERIM_TEXT_BYTES = 16 * 1024;
const MAX_SLACK_TEXT_LENGTH = 40000;
const MEMBERS_PAGE_SIZE = 200;
const MAX_MEMBERS_PAGES = 100;

const TIMESTAMP = /^\d{10}\.\d{6}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const UNSAFE_CONTROL = /(?![\n\r\t])\p{Cc}/u;
const TEAM_ID = /^T[A-Z0-9]+$/;
const APP_ID = /^A[A-Z0-9]+$/;
const USER_ID = /^[UW][A-Z0-9]+$/;
const CHANNEL_ID = /^[CG][A-Z0-9]+$/;

const DECODED_ENTITIES = { "&lt;": "<", "&gt;": ">", "&amp;": "&" };
const ENCODED_ENTITIES = { "<": "&lt;", ">": "&gt;", "&": "&amp;" };

const FORBIDDEN_ROOM_FLAGS = [
  "is_im",
  "is_mpim",
  "is_archived",
  "is_shared",
  "is_ext_shared",
  "is_org_shared",
  "is_pending_ext_shared",
];

const ROOM_TEAM_LISTS = [
  "shared_team_ids",
  "internal_team_ids",
  "connected_team_ids",
  "pending_connected_team_ids",
  "pending_shared",
];

const DEFINITE_REJECTIONS = new Set([
  "access_denied",
  "account_inactive",
  "cannot_reply_to_message",
  "channel_not_found",
  "invalid_arguments",
  "invalid_auth",
  "is_archived",
  "message_limit_exceeded",
  "missing_scope",
  "msg_too_long",
  "no_permission",
  "no_text",
  "not_authed",
  "not_in_channel",
  "rate_limited",
  "ratelimited",
  "restricted_action",
  "restricted_action_read_only_channel",
  "restricted_action_thread_locked",
  "restricted_action_thread_only_channel",
  "token_expired",
  "token_revoked",
]);

const isRecord = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const matchesPattern = (value, pattern) =>
  typeof value === "string" && pattern.test(value);

const isAbsent = (value) => value === undefined || value === null;

const digest = (...parts) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

const timestampMs = (ts) => {
  const [seconds, micros] = ts.split(".");
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
};

const isSafeText = (text, maxBytes) =>
  typeof text === "string" &&
  text.trim() !== "" &&
  text.isWellFormed() &&
  !UNSAFE_CONTROL.test(text) &&
  Buffer.byteLength(text, "utf8") <= maxBytes;

const decodeEntities = (text) =>
  text.replace(/&(?:lt|gt|amp);/g, (entity) => DECODED_ENTITIES[entity]);

const encodeEntities = (text) =>
  text.replace(/[<>&]/g, (character) => ENCODED_ENTITIES[character]);

const sendError = (message, definitelyNotSent = false) => {
  const error = new Error(message);
  if (definitelyNotSent) {
    error.definitelyNotSent = true;
  }
  return error;
};

const slackErrorCode = (error) => {
  if (error?.code === "slack_webapi_rate_limited_error") {
    return "ratelimited";
  }
  if (error?.code === "slack_webapi_platform_error") {
    return error.data?.error;
  }
  return undefined;
};

const failedSend = (code) =>
  DEFINITE_REJECTIONS.has(code)
    ? sendError("slack_send_rejected", true)
    : sendError("slack_send_unknown");

const requireIdentity = (name, value, pattern) => {
  if (!matchesPattern(value, pattern)) {
    throw new TypeError(`slack ${name} is invalid`);
  }
};

const requireClient = (client) => {
  const methods = [
    client?.conversations?.info,
    client?.conversations?.members,
    client?.chat?.postMessage,
  ];
  if (methods.some((method) => typeof method !== "function")) {
    throw new TypeError("slack client is invalid");
  }
  if (client.retryConfig?.retries !== 0 || client.rejectRateLimitedCalls !== true) {
    throw new TypeError("slack client retries must be disabled");
  }
};

export function createSlackAdapter({
  teamId,
  appId,
  botUserId,
  channelId,
  allowedUserIds,
  client,
} = {}) {
  requireIdentity("teamId", teamId, TEAM_ID);
  requireIdentity("appId", appId, APP_ID);
  requireIdentity("botUserId", botUserId, USER_ID);
  requireIdentity("channelId", channelId, CHANNEL_ID);
  if (!Array.isArray(allowedUserIds) || allowedUserIds.length === 0) {
    throw new TypeError("slack allowedUserIds is invalid");
  }
  for (const userId of allowedUserIds) {
    requireIdentity("allowedUserIds", userId, USER_ID);
  }
  const allowedUsers = new Set(allowedUserIds);
  if (
    allowedUsers.size !== allowedUserIds.length ||
    allowedUsers.has(botUserId)
  ) {
    throw new TypeError("slack allowedUserIds is invalid");
  }
  requireClient(client);

  const expectedMembers = new Set([...allowedUsers, botUserId]);
  const botMention = new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`, "g");

  const isOwnTeamOrAbsent = (value) => isAbsent(value) || value === teamId;

  const replyTargetFor = (threadId, senderId, externalEventId) =>
    digest(
      "orka.slack.reply.v1",
      teamId,
      appId,
      botUserId,
      channelId,
      threadId,
      senderId,
      externalEventId,
    );

  const isPinnedEnvelope = (input) =>
    isRecord(input) &&
    input.type === "event_callback" &&
    input.team_id === teamId &&
    input.api_app_id === appId &&
    isOwnTeamOrAbsent(input.context_team_id) &&
    (isAbsent(input.is_ext_shared_channel) ||
      input.is_ext_shared_channel === false) &&
    (isAbsent(input.authorizations) ||
      (Array.isArray(input.authorizations) &&
        input.authorizations.some((entry) => entry?.user_id === botUserId)));

  const isApprovedMention = (message) =>
    isRecord(message) &&
    message.type === "app_mention" &&
    message.channel === channelId &&
    (isAbsent(message.channel_type) || message.channel_type === "group") &&
    allowedUsers.has(message.user) &&
    [message.team, message.user_team, message.source_team].every(
      isOwnTeamOrAbsent,
    ) &&
    [
      message.subtype,
      message.bot_id,
      message.bot_profile,
      message.app_id,
      message.edited,
    ].every(isAbsent) &&
    matchesPattern(message.ts, TIMESTAMP) &&
    (isAbsent(message.thread_ts) ||
      matchesPattern(message.thread_ts, TIMESTAMP)) &&
    typeof message.text === "string";

  const isRoute = (event) =>
    isRecord(event) &&
    event.protocolVersion === PROTOCOL_VERSION &&
    event.eventType === EVENT_TYPE &&
    event.accountId === teamId &&
    event.contextId === channelId &&
    matchesPattern(event.threadId, TIMESTAMP) &&
    allowedUsers.has(event.sender?.id) &&
    matchesPattern(event.externalEventId, DIGEST) &&
    event.replyTarget ===
      replyTargetFor(event.threadId, event.sender.id, event.externalEventId);

  const isPrivateRoom = (room) =>
    room.id === channelId &&
    room.is_private === true &&
    FORBIDDEN_ROOM_FLAGS.every((flag) => room[flag] === false) &&
    isOwnTeamOrAbsent(room.context_team_id) &&
    ROOM_TEAM_LISTS.every(
      (list) =>
        isAbsent(room[list]) ||
        (Array.isArray(room[list]) &&
          room[list].every((entry) => entry === teamId)),
    );

  const hasExactMembers = async () => {
    const seenMembers = new Set();
    const seenCursors = new Set();
    let cursor = "";
    for (let page = 0; page < MAX_MEMBERS_PAGES; page += 1) {
      const response = await client.conversations.members({
        channel: channelId,
        limit: MEMBERS_PAGE_SIZE,
        ...(cursor === "" ? {} : { cursor }),
      });
      if (response?.ok !== true || !Array.isArray(response.members)) {
        throw new Error("slack_members_invalid");
      }
      for (const member of response.members) {
        if (!expectedMembers.has(member)) {
          return false;
        }
        seenMembers.add(member);
      }
      cursor = response.response_metadata?.next_cursor ?? "";
      if (typeof cursor !== "string" || seenCursors.has(cursor)) {
        throw new Error("slack_members_invalid");
      }
      if (cursor === "") {
        return seenMembers.size === expectedMembers.size;
      }
      seenCursors.add(cursor);
    }
    throw new Error("slack_members_invalid");
  };

  const normalize = (input, nowMs = Date.now()) => {
    if (
      !Number.isFinite(nowMs) ||
      !isPinnedEnvelope(input) ||
      !isApprovedMention(input.event)
    ) {
      return null;
    }
    const message = input.event;
    const occurredMs = timestampMs(message.ts);
    if (
      nowMs - occurredMs > MAX_AGE_MS ||
      occurredMs - nowMs > MAX_FUTURE_MS
    ) {
      return null;
    }
    const withoutMention = message.text.replace(botMention, "");
    if (withoutMention === message.text) {
      return null;
    }
    const text = decodeEntities(withoutMention.trim());
    if (!isSafeText(text, MAX_TEXT_BYTES)) {
      return null;
    }
    const threadId = message.thread_ts ?? message.ts;
    const externalEventId = digest(
      "orka.slack.event.v1",
      teamId,
      appId,
      channelId,
      message.ts,
    );
    return Object.freeze({
      protocolVersion: PROTOCOL_VERSION,
      externalEventId,
      eventType: EVENT_TYPE,
      accountId: teamId,
      contextId: channelId,
      threadId,
      sender: Object.freeze({ id: message.user }),
      text,
      replyTarget: replyTargetFor(threadId, message.user, externalEventId),
      occurredAt: new Date(occurredMs).toISOString(),
    });
  };

  const audience = async (event) => {
    if (!isRoute(event)) {
      return false;
    }
    try {
      const response = await client.conversations.info({ channel: channelId });
      if (response?.ok !== true || !isRecord(response.channel)) {
        throw new Error("slack_room_invalid");
      }
      return isPrivateRoom(response.channel) && (await hasExactMembers());
    } catch {
      throw new Error("slack_audience_unknown");
    }
  };

  const send = async (event, delivery) => {
    if (
      !isRoute(event) ||
      !isRecord(delivery) ||
      ["accountId", "contextId", "threadId", "replyTarget"].some(
        (field) => delivery[field] !== event[field],
      )
    ) {
      throw sendError("slack_route_rejected", true);
    }
    const maxBytes =
      delivery.kind === "message" ? MAX_INTERIM_TEXT_BYTES : MAX_TEXT_BYTES;
    if (!isSafeText(delivery.text, maxBytes)) {
      throw sendError("slack_text_rejected", true);
    }
    const text = encodeEntities(delivery.text);
    if (text.length > MAX_SLACK_TEXT_LENGTH) {
      throw sendError("slack_text_rejected", true);
    }
    const threadId = event.threadId;
    let response;
    try {
      response = await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadId,
        reply_broadcast: false,
        text,
        mrkdwn: false,
        parse: "none",
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      });
    } catch (error) {
      throw failedSend(slackErrorCode(error));
    }
    if (response?.ok !== true) {
      throw failedSend(response?.error);
    }
    const postedThread = response.message?.thread_ts;
    if (
      response.channel !== channelId ||
      !matchesPattern(response.ts, TIMESTAMP) ||
      (!isAbsent(postedThread) && postedThread !== threadId)
    ) {
      throw sendError("slack_send_unknown");
    }
    return response.ts;
  };

  return Object.freeze({ normalize, audience, send });
}

export function registerSlack(app, ingest) {
  if (typeof app?.event !== "function" || typeof ingest !== "function") {
    throw new TypeError("slack registration is invalid");
  }
  app.event("app_mention", async ({ body }) => {
    try {
      await ingest(body);
    } catch {
      throw new Error("slack_ingest_failed");
    }
  });
}
