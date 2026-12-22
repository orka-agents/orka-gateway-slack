import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';

import { createChat } from './chat.mjs';
import { Ledger } from './ledger.mjs';
import { createSlackRoom, slack, PROVIDER_DETAIL, QUESTION } from './slack-fixture.mjs';
import { registerSlack } from './slack.mjs';
import { createTransport } from './transport.mjs';

const EVENTS_PATH = '/api/v1/gateways/synthetic/chat/events';
const PROGRESS = 'Checking the rollout now.';
const ANSWER = 'The rollout finished.';
const CHECKED = Object.freeze({ orkaReplyGate: 'checked-v1' });
const FAILURES = ['retryableError', 'nonRetryableError'];
const OPAQUE = /^[0-9a-f]{64}$/;

async function listen(listener) {
  const server = http.createServer(listener);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function startOrka(inboundToken) {
  const orka = {
    mode: 'available',
    admission: 'accepted',
    requests: 0,
    received: [],
    events: new Map(),
  };
  const server = await listen(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    orka.requests += 1;
    orka.received.push([request.url, ...request.rawHeaders, body].join('\n'));
    if (request.headers.authorization !== `Bearer ${inboundToken}`) {
      sendJson(response, 401, { error: 'unauthorized' });
      return;
    }
    if (request.method !== 'POST' || request.url !== EVENTS_PATH) {
      sendJson(response, 404, { error: 'not found' });
      return;
    }
    if (orka.mode === 'unavailable') {
      sendJson(response, 503, { error: PROVIDER_DETAIL });
      return;
    }
    const envelope = JSON.parse(body);
    const existing = orka.events.get(envelope.externalEventId);
    const record = existing ?? { eventId: `gev-${orka.events.size + 1}`, envelope };
    orka.events.set(envelope.externalEventId, record);
    if (orka.mode === 'acknowledgementLost') {
      response.destroy();
      return;
    }
    sendJson(response, 202, {
      status: existing === undefined ? orka.admission : 'duplicate',
      eventId: record.eventId,
      state: 'Queued',
    });
  });
  return Object.assign(orka, server);
}

async function startFlow(t, room, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'chat-flow-'));
  const inboundToken = randomBytes(24).toString('hex');
  const outboundToken = randomBytes(24).toString('hex');
  const inboundTokenFile = join(directory, 'inbound');
  const outboundTokenFile = join(directory, 'outbound');
  await writeFile(inboundTokenFile, inboundToken);
  await writeFile(outboundTokenFile, outboundToken);
  const orka = await startOrka(inboundToken);

  let chat;
  let ledger;
  let server;
  let deliveries = 0;

  const start = async () => {
    ledger = new Ledger(join(directory, 'ledger.sqlite'));
    chat = createChat({
      adapter: room.createAdapter(),
      transport: createTransport({
        origin: orka.origin,
        namespace: 'synthetic',
        gateway: 'chat',
        inboundTokenFile,
        outboundTokenFile,
        allowInsecureLoopback: true,
      }),
      ledger,
      ...options,
    });
    server = await listen(chat.handler);
  };

  const stop = async () => {
    const running = server;
    server = undefined;
    await running?.close();
    ledger?.close();
  };

  t.after(async () => {
    await stop();
    await orka.close();
    await rm(directory, { recursive: true, force: true });
  });
  await start();

  const ingest = (payload) => chat.ingest(payload);

  const post = async (delivery, token = outboundToken) => {
    const response = await fetch(`${server.origin}/v1/deliveries`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(delivery),
    });
    return { status: response.status, body: await response.json() };
  };

  return {
    orka,
    ingest,
    post,
    secrets: [inboundToken, outboundToken],
    ask: async (payload) => {
      const known = orka.events.size;
      const { status } = await ingest(payload);
      assert.equal(status, 'accepted');
      assert.equal(orka.events.size, known + 1);
      return [...orka.events.values()].at(-1);
    },
    delivery: ({ eventId, envelope }, overrides = {}) => {
      deliveries += 1;
      const id = `gdl-${deliveries}`;
      return {
        protocolVersion: 'orka.gateway.v1',
        deliveryId: id,
        idempotencyId: id,
        originatingEventId: eventId,
        taskRef: { namespace: 'synthetic', name: `task-${eventId}` },
        sessionRef: { namespace: 'synthetic', name: 'session-chat' },
        kind: 'final',
        accountId: envelope.accountId,
        contextId: envelope.contextId,
        threadId: envelope.threadId,
        replyTarget: envelope.replyTarget,
        text: ANSWER,
        metadata: CHECKED,
        ...overrides,
      };
    },
    deliver: async (delivery) => {
      const { status, body } = await post(delivery);
      assert.equal(status, 200);
      return body;
    },
    restart: async () => {
      await stop();
      await start();
    },
    storedBytes: async () => {
      await stop();
      const names = (await readdir(directory)).filter((name) => name.startsWith('ledger'));
      return Buffer.concat(await Promise.all(names.map((name) => readFile(join(directory, name)))));
    },
  };
}

function assertDelivered(receipt, post) {
  assert.deepEqual(receipt, { status: 'delivered', providerMessageId: post.id });
}

function assertRefused(receipt) {
  assert.ok(FAILURES.includes(receipt.status), `unexpected status ${receipt.status}`);
  assert.equal(Object.hasOwn(receipt, 'providerMessageId'), false);
  assert.equal(JSON.stringify(receipt).includes(PROVIDER_DETAIL), false);
}

async function assertSafeRejection(promise, privateValues) {
  await assert.rejects(promise, (error) => {
    const rendered = inspect(error, { depth: 10, showHidden: true });
    for (const value of [PROVIDER_DETAIL, QUESTION, ...privateValues]) {
      assert.equal(rendered.includes(value), false);
    }
    return true;
  });
}

describe('Slack two-way flow', () => {
  test('carries a question to Orka and its replies back to the same thread', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const payload = room.question();
    const record = await flow.ask(payload);

    const { envelope } = record;
    assert.equal(envelope.protocolVersion, 'orka.gateway.v1');
    assert.equal(envelope.eventType, 'text');
    assert.equal(envelope.accountId, slack.team);
    assert.equal(envelope.contextId, slack.channel);
    assert.deepEqual(envelope.sender, { id: slack.alex });
    assert.equal(envelope.text, QUESTION);
    assert.match(envelope.externalEventId, OPAQUE);
    assert.match(envelope.replyTarget, OPAQUE);
    assert.equal(room.attempts.length, 0);

    for (const [kind, text] of [['message', PROGRESS], ['final', ANSWER]]) {
      const reads = room.audienceReads;
      const receipt = await flow.deliver(flow.delivery(record, { kind, text }));
      assertDelivered(receipt, room.posts.at(-1));
      assert.ok(room.audienceReads > reads, 'each delivery reads the current membership');
    }
    assert.deepEqual(
      room.posts.map(({ destination, text }) => ({ destination, text })),
      [PROGRESS, ANSWER].map((text) => ({ destination: room.destination(payload), text })),
    );
    assert.equal(room.attempts.length, 2);
  });

  test('sends no provider metadata to Orka', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const at = room.tick();
    const extras = {
      context: 'synthetic-event-context',
      verification: 'synthetic-verification',
      clientMessage: 'synthetic-client-message',
      profile: 'Synthetic Alex',
      block: 'synthetic-block',
      file: 'F0SYNTH',
      fileName: 'synthetic-notes.txt',
      metadata: 'synthetic_metadata',
    };
    const payload = room.question({
      at,
      body: { event_context: extras.context, token: extras.verification },
      event: {
        client_msg_id: extras.clientMessage,
        user_profile: { display_name: extras.profile },
        blocks: [{ type: 'rich_text', block_id: extras.block }],
        files: [{ id: extras.file, name: extras.fileName }],
        metadata: { event_type: extras.metadata, event_payload: {} },
      },
    });
    const record = await flow.ask(payload);

    const { envelope } = record;
    assert.match(envelope.externalEventId, OPAQUE);
    assert.match(envelope.replyTarget, OPAQUE);
    assert.deepEqual(envelope, {
      protocolVersion: 'orka.gateway.v1',
      externalEventId: envelope.externalEventId,
      eventType: 'text',
      accountId: slack.team,
      contextId: slack.channel,
      threadId: payload.event.thread_ts,
      sender: { id: slack.alex },
      text: QUESTION,
      replyTarget: envelope.replyTarget,
      occurredAt: new Date(at).toISOString(),
    });

    assertDelivered(await flow.deliver(flow.delivery(record)), room.posts[0]);
    assert.equal(flow.orka.received.length, 1);
    const [received] = flow.orka.received;
    const source = JSON.stringify(payload);
    const providerValues = [slack.app, slack.bot, payload.event_id, ...Object.values(extras)];
    for (const value of providerValues) {
      assert.ok(source.includes(value), `${value} is part of the Slack payload`);
      assert.equal(received.includes(value), false, `${value} reached Orka`);
    }
  });

  test('ignores unapproved input without contacting Orka', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    for (const [name, payload] of Object.entries(room.unapproved())) {
      const { status } = await flow.ingest(payload);
      assert.equal(status, 'ignored', name);
    }
    assert.equal(flow.orka.requests, 0);
    assert.equal(room.attempts.length, 0);
  });

  test('keeps alternate threads apart and refuses a crossed route', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const firstPayload = room.question({ thread: 'first' });
    const secondPayload = room.question({ thread: 'second' });
    const first = await flow.ask(firstPayload);
    const second = await flow.ask(secondPayload);
    assert.notEqual(first.envelope.threadId, second.envelope.threadId);

    const { threadId, replyTarget } = second.envelope;
    const crossed = [
      { threadId },
      { replyTarget },
      { threadId, replyTarget },
      { threadId: undefined },
      { originatingEventId: second.eventId },
      { originatingEventId: 'gev-unknown' },
      { accountId: 'elsewhere' },
      { contextId: 'elsewhere' },
    ];
    for (const overrides of crossed) {
      assertRefused(await flow.deliver(flow.delivery(first, overrides)));
    }
    assert.equal(room.attempts.length, 0);

    const answers = [
      [second, secondPayload, 'Second thread answer.'],
      [first, firstPayload, 'First thread answer.'],
    ];
    for (const [record, payload, text] of answers) {
      assertDelivered(await flow.deliver(flow.delivery(record, { text })), room.posts.at(-1));
      assert.equal(room.posts.at(-1).text, text);
      assert.deepEqual(room.posts.at(-1).destination, room.destination(payload));
    }
    assert.equal(room.attempts.length, answers.length);
  });

  test('answers follow-ups from different participants in the same thread', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const rootPayload = room.question({ event: { thread_ts: undefined } });
    const threadId = rootPayload.event.ts;
    const followUp = (user, text) => room.question({ text, event: { user, thread_ts: threadId } });

    const opening = await flow.ask(rootPayload);
    const blakeAsks = await flow.ask(followUp(slack.blake, 'which region was last'));
    assert.deepEqual(opening.envelope.sender, { id: slack.alex });
    assert.deepEqual(blakeAsks.envelope.sender, { id: slack.blake });
    assert.equal(blakeAsks.envelope.text, 'which region was last');

    const { requests } = flow.orka;
    const { status } = await flow.ingest(followUp(slack.stranger, 'include me too'));
    assert.equal(status, 'ignored');
    assert.equal(flow.orka.requests, requests);

    for (const [record, other] of [[opening, blakeAsks], [blakeAsks, opening]]) {
      const crossed = [
        { replyTarget: other.envelope.replyTarget },
        { originatingEventId: other.eventId },
      ];
      for (const overrides of crossed) {
        assertRefused(await flow.deliver(flow.delivery(record, overrides)));
      }
    }
    assert.equal(room.attempts.length, 0);

    const answer = async (record, text) => {
      assertDelivered(await flow.deliver(flow.delivery(record, { text })), room.posts.at(-1));
    };
    await answer(blakeAsks, 'The north region was last.');
    await answer(opening, ANSWER);

    await flow.restart();
    const alexAsks = await flow.ask(followUp(slack.alex, 'were there any errors'));
    assert.deepEqual(alexAsks.envelope.sender, { id: slack.alex });
    await answer(alexAsks, 'There were no errors.');

    const envelopes = [opening, blakeAsks, alexAsks].map(({ envelope }) => envelope);
    for (const envelope of envelopes) assert.equal(envelope.threadId, threadId);
    for (const field of ['externalEventId', 'replyTarget']) {
      assert.equal(new Set(envelopes.map((envelope) => envelope[field])).size, envelopes.length);
    }
    const destination = room.destination(rootPayload);
    assert.deepEqual(
      room.posts.map((post) => ({ destination: post.destination, text: post.text })),
      ['The north region was last.', ANSWER, 'There were no errors.']
        .map((text) => ({ destination, text })),
    );
    assert.equal(room.attempts.length, envelopes.length);
  });

  test('refuses replies after the audience changes', async (t) => {
    for (const change of ['join', 'leave']) {
      await t.test(change, async (t) => {
        const room = createSlackRoom();
        const flow = await startFlow(t, room);
        const record = await flow.ask(room.question());
        const progress = flow.delivery(record, { kind: 'message', text: PROGRESS });
        assertDelivered(await flow.deliver(progress), room.posts[0]);
        room[change]();
        assertRefused(await flow.deliver(flow.delivery(record)));
        assert.equal(room.attempts.length, 1);
      });
    }
  });

  test('retries the same delivery after the audience was unavailable', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const delivery = flow.delivery(await flow.ask(room.question()));
    room.audienceAvailable = false;
    const unavailable = await flow.deliver(delivery);
    assertRefused(unavailable);
    assert.equal(unavailable.status, 'retryableError');
    assert.equal(room.attempts.length, 0);

    room.audienceAvailable = true;
    assertDelivered(await flow.deliver(delivery), room.posts[0]);
    assert.equal(room.attempts.length, 1);
  });

  test('retries the same delivery after a definite provider rejection', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const delivery = flow.delivery(await flow.ask(room.question()));
    room.outcome = 'rejected';
    const rejected = await flow.deliver(delivery);
    assertRefused(rejected);
    assert.equal(rejected.status, 'retryableError');
    assert.equal(room.attempts.length, 1);
    assert.equal(room.posts.length, 0);

    room.outcome = 'delivered';
    assertDelivered(await flow.deliver(delivery), room.posts[0]);
    assert.equal(room.attempts.length, 2);
    assert.equal(room.posts.length, 1);
  });

  test('never resends after an unknown outcome, including after a restart', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const delivery = flow.delivery(await flow.ask(room.question()));
    room.outcome = 'lost';
    assertRefused(await flow.deliver(delivery));
    assert.equal(room.posts.length, 1);

    room.outcome = 'delivered';
    assertRefused(await flow.deliver(delivery));
    await flow.restart();
    assertRefused(await flow.deliver(delivery));
    assert.equal(room.attempts.length, 1);

    const next = await flow.ask(room.question());
    assertDelivered(await flow.deliver(flow.delivery(next)), room.posts[1]);
    assert.equal(room.attempts.length, 2);
  });

  test('replays the original receipt for a duplicate delivery', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const delivery = flow.delivery(await flow.ask(room.question()));
    const original = await flow.deliver(delivery);
    assertDelivered(original, room.posts[0]);
    assert.deepEqual(await flow.deliver(delivery), original);
    await flow.restart();
    assert.deepEqual(await flow.deliver(delivery), original);
    assertRefused(await flow.deliver({ ...delivery, text: 'A different answer.' }));
    assert.equal(room.attempts.length, 1);
  });

  test('sends once when the same delivery arrives concurrently', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const delivery = flow.delivery(await flow.ask(room.question()));
    const started = Promise.withResolvers();
    const held = Promise.withResolvers();
    room.beforeSend = async () => {
      started.resolve();
      await held.promise;
    };
    const first = flow.deliver(delivery);
    await Promise.race([started.promise, first]);
    const second = flow.deliver(delivery);
    await delay(50);
    held.resolve();
    const [firstReceipt, secondReceipt] = await Promise.all([first, second]);

    assert.equal(room.attempts.length, 1);
    assertDelivered(firstReceipt, room.posts[0]);
    if (secondReceipt.status === 'delivered') assert.deepEqual(secondReceipt, firstReceipt);
    else assertRefused(secondReceipt);
    assert.deepEqual(await flow.deliver(delivery), firstReceipt);
    assert.equal(room.attempts.length, 1);
  });

  test('sends no new interim message after the final reply', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const record = await flow.ask(room.question());
    const progress = flow.delivery(record, { kind: 'message', text: PROGRESS });
    const original = await flow.deliver(progress);
    assertDelivered(await flow.deliver(flow.delivery(record)), room.posts[1]);

    assertRefused(await flow.deliver(flow.delivery(record, { kind: 'message', text: PROGRESS })));
    assert.deepEqual(await flow.deliver(progress), original);
    assert.equal(room.attempts.length, 2);
  });

  test('accepts a redelivered question once and answers it once', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const payload = room.question();
    const record = await flow.ask(payload);
    const { status } = await flow.ingest(room.redeliver(payload));
    assert.equal(status, 'duplicate');
    assert.equal(flow.orka.events.size, 1);
    assertDelivered(await flow.deliver(flow.delivery(record)), room.posts[0]);
    assert.equal(room.attempts.length, 1);
  });

  test('recovers a question when Orka or its acknowledgement was unavailable', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const payload = room.question();
    flow.orka.mode = 'unavailable';
    await assertSafeRejection(flow.ingest(payload), flow.secrets);
    assert.equal(flow.orka.events.size, 0);

    flow.orka.mode = 'acknowledgementLost';
    await assertSafeRejection(flow.ingest(room.redeliver(payload)), flow.secrets);
    assert.equal(flow.orka.events.size, 1);

    flow.orka.mode = 'available';
    const { status } = await flow.ingest(room.redeliver(payload));
    assert.equal(status, 'duplicate');
    assert.equal(flow.orka.events.size, 1);
    const [record] = flow.orka.events.values();
    assertDelivered(await flow.deliver(flow.delivery(record)), room.posts[0]);
    assert.deepEqual(room.posts[0].destination, room.destination(payload));
  });

  test('reports questions that Orka did not queue', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    for (const admission of ['rejected', 'deadLettered']) {
      flow.orka.admission = admission;
      const { status } = await flow.ingest(room.question());
      assert.equal(status, admission);
    }
    assert.equal(room.attempts.length, 0);
  });

  test('sends only authenticated, gate-checked and permitted replies', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room, { blockedTerms: ['synthetic codename'] });
    const record = await flow.ask(room.question());
    const refused = [
      { metadata: undefined },
      { metadata: {} },
      { metadata: { orkaReplyGate: 'unchecked' } },
      { text: 'The Synthetic Codename rollout finished.' },
      { text: '@everyone the rollout finished.' },
    ];
    for (const overrides of refused) {
      assertRefused(await flow.deliver(flow.delivery(record, overrides)));
    }
    const [inboundToken] = flow.secrets;
    assert.equal((await flow.post(flow.delivery(record), inboundToken)).status, 401);
    assert.equal(room.attempts.length, 0);
  });

  test('keeps the conversation text out of the ledger', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const record = await flow.ask(room.question());
    assertDelivered(await flow.deliver(flow.delivery(record)), room.posts[0]);
    const stored = await flow.storedBytes();
    assert.ok(stored.includes(record.eventId));
    assert.equal(stored.includes(QUESTION), false);
    assert.equal(stored.includes(ANSWER), false);
  });

  test('surfaces a transient failure so the event can be redelivered', async (t) => {
    const room = createSlackRoom();
    const flow = await startFlow(t, room);
    const listeners = new Map();
    registerSlack({ event: (name, listener) => listeners.set(name, listener) }, flow.ingest);
    const listener = listeners.get('app_mention');
    const body = room.question();

    flow.orka.mode = 'unavailable';
    await assert.rejects(listener({ body, event: body.event }), { message: 'slack_ingest_failed' });
    assert.equal(flow.orka.events.size, 0);

    flow.orka.mode = 'available';
    const redelivered = room.redeliver(body);
    await listener({ body: redelivered, event: redelivered.event });
    const [record] = flow.orka.events.values();
    assertDelivered(await flow.deliver(flow.delivery(record)), room.posts[0]);
    assert.deepEqual(room.posts[0].destination, room.destination(body));
  });
});

test('releases a claim when its route expires before the audience check', async () => {
  const delivery = { originatingEventId: 'expired', text: ANSWER, metadata: CHECKED };
  const calls = [];
  const chat = createChat({
    adapter: {
      audience() { calls.push('audience'); },
      send() { calls.push('send'); },
    },
    ledger: {
      claim() { return { state: 'claimed' }; },
      route() { return null; },
      release(request) { calls.push(request); },
    },
    transport: { handler: (deliver) => deliver },
  });
  const result = await chat.deliver(delivery);
  assert.equal(result.status, 'nonRetryableError');
  assert.deepEqual(calls, [delivery]);
});
