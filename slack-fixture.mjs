import { createSlackAdapter } from './slack.mjs';

const PROVIDER_DETAIL = 'synthetic provider detail';
const QUESTION = 'did the rollout finish';
const MINUTE_MS = 60_000;

const slack = Object.freeze({
  team: 'T0SYNTH',
  otherTeam: 'T0OTHER',
  app: 'A0SYNTH',
  bot: 'U0BOT',
  channel: 'C0ROOM',
  alex: 'U0ALEX',
  blake: 'U0BLAKE',
  stranger: 'U0STRANGER',
});

function createRoomState() {
  const startedAt = Date.now() - MINUTE_MS;
  let ticks = 0;
  const room = {
    members: [slack.alex, slack.blake],
    audienceAvailable: true,
    audienceReads: 0,
    outcome: 'delivered',
    beforeSend: async () => {},
    attempts: [],
    posts: [],
    roots: {
      first: startedAt - 60 * MINUTE_MS,
      second: startedAt - 30 * MINUTE_MS,
    },
    join: () => room.members.push(slack.stranger),
    leave: () => room.members.pop(),
    tick: () => {
      ticks += 1;
      return startedAt + ticks * 10;
    },
    readMembers: () => {
      room.audienceReads += 1;
      if (!room.audienceAvailable) throw new Error(PROVIDER_DETAIL);
      return [...room.members];
    },
    attempt: async (post) => {
      room.attempts.push(post);
      await room.beforeSend();
      if (room.outcome !== 'rejected') room.posts.push(post);
      return room.outcome;
    },
  };
  return room;
}

function slackTimestamp(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  return `${seconds}.${String(milliseconds % 1000).padStart(3, '0')}000`;
}

function createSlackRoom() {
  const room = createRoomState();

  const client = {
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    conversations: {
      info: async ({ channel }) => ({
        ok: true,
        channel: {
          id: channel,
          is_private: true,
          is_im: false,
          is_mpim: false,
          is_archived: false,
          is_shared: false,
          is_ext_shared: false,
          is_org_shared: false,
          is_pending_ext_shared: false,
          shared_team_ids: [slack.team],
          pending_shared: [],
        },
      }),
      members: async () => ({
        ok: true,
        members: [...room.readMembers(), slack.bot],
        response_metadata: { next_cursor: '' },
      }),
    },
    chat: {
      postMessage: async (request) => {
        const id = slackTimestamp(room.tick());
        const outcome = await room.attempt({
          id,
          destination: {
            channel: request.channel,
            thread: request.thread_ts,
            broadcast: request.reply_broadcast,
          },
          text: request.text,
        });
        if (outcome !== 'delivered') {
          const code = outcome === 'rejected'
            ? 'slack_webapi_rate_limited_error'
            : 'slack_webapi_request_error';
          throw Object.assign(new Error(PROVIDER_DETAIL), { code });
        }
        return {
          ok: true,
          channel: request.channel,
          ts: id,
          message: { thread_ts: request.thread_ts },
        };
      },
    },
  };

  const question = ({ thread = 'first', text = QUESTION, at = room.tick(), event, body } = {}) => ({
    type: 'event_callback',
    team_id: slack.team,
    api_app_id: slack.app,
    event_id: `Ev0${at}`,
    is_ext_shared_channel: false,
    authorizations: [{ team_id: slack.team, user_id: slack.bot, is_bot: true }],
    event: {
      type: 'app_mention',
      team: slack.team,
      channel: slack.channel,
      user: slack.alex,
      ts: slackTimestamp(at),
      thread_ts: slackTimestamp(room.roots[thread]),
      text: `<@${slack.bot}> ${text}`,
      ...event,
    },
    ...body,
  });

  return Object.assign(room, {
    question,
    createAdapter: () => createSlackAdapter({
      teamId: slack.team,
      appId: slack.app,
      botUserId: slack.bot,
      channelId: slack.channel,
      allowedUserIds: [slack.alex, slack.blake],
      client,
    }),
    redeliver: (payload) => ({ ...structuredClone(payload), event_id: 'Ev0REDELIVERED' }),
    destination: ({ event }) => ({
      channel: event.channel,
      thread: event.thread_ts ?? event.ts,
      broadcast: false,
    }),
    unapproved: () => ({
      'an unknown sender': question({ event: { user: slack.stranger } }),
      'a bot sender': question({ event: { bot_id: 'B0SYNTH' } }),
      'an edited message': question({ event: { edited: { user: slack.alex, ts: '1' } } }),
      'another workspace': question({ body: { team_id: slack.otherTeam } }),
      'another room': question({ event: { channel: 'C0OTHER' } }),
      'a direct message': question({ event: { channel: 'D0DIRECT', channel_type: 'im' } }),
      'an unaddressed message': question({ event: { text: QUESTION } }),
      'a stale message': question({ at: Date.now() - 6 * MINUTE_MS }),
    }),
  });
}

export { createSlackRoom, slack, PROVIDER_DETAIL, QUESTION };
