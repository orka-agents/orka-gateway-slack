import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createSlackChat } from './host.mjs';

const SLACK_TEAM = 'T0SYNTH';
const SLACK_APP = 'A0SYNTH';
const SLACK_BOT = 'U0BOT';
const SLACK_ROOM = 'C0ROOM';
const SLACK_USERS = ['U0ALICE', 'U0BLAKE'];

function call(options, body, client = http) {
  return new Promise((resolve, reject) => {
    const request = client.request({ host: '127.0.0.1', agent: false, ...options });
    request.on('error', reject);
    request.on('response', async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
      } catch (error) {
        reject(error);
      }
    });
    request.end(body);
  });
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'chat-host-'));
  const token = randomBytes(24).toString('hex');
  const inboundTokenFile = join(directory, 'inbound');
  const outboundTokenFile = join(directory, 'outbound');
  await writeFile(inboundTokenFile, randomBytes(24).toString('hex'));
  await writeFile(outboundTokenFile, token);

  const orka = { status: 202, events: [] };
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const event = JSON.parse(Buffer.concat(chunks).toString());
    orka.events.push(event);
    response.writeHead(orka.status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ status: 'accepted', eventId: eventIdFor(event), state: 'Queued' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const hosts = [];
  t.after(async () => {
    await Promise.all(hosts.map((host) => host.close()));
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  });

  const track = (host) => {
    hosts.push(host);
    return host;
  };
  const start = async (host) => {
    const { address, port } = await track(host).listen({ loopback: true, port: 0 });
    assert.equal(address, '127.0.0.1');
    return (delivery) => call({
      port,
      path: '/v1/deliveries',
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    }, JSON.stringify(delivery));
  };
  const options = {
    ledgerFile: join(directory, 'ledger.sqlite'),
    transport: {
      origin: `http://127.0.0.1:${server.address().port}`,
      namespace: 'synthetic',
      gateway: 'chat',
      inboundTokenFile,
      outboundTokenFile,
      allowInsecureLoopback: true,
    },
  };
  return { options, orka, start, token, track };
}

function eventIdFor(event) {
  return `gev-${event.externalEventId.slice(0, 16)}`;
}

function deliveryFor(event, overrides = {}) {
  return {
    protocolVersion: 'orka.gateway.v1',
    deliveryId: 'gdl-synthetic',
    idempotencyId: 'gdl-synthetic',
    originatingEventId: eventIdFor(event),
    kind: 'final',
    accountId: event.accountId,
    contextId: event.contextId,
    threadId: event.threadId,
    replyTarget: event.replyTarget,
    text: 'The build passed.',
    metadata: { orkaReplyGate: 'checked-v1' },
    ...overrides,
  };
}

function assertNotDelivered(result) {
  assert.notEqual(result.body.status, 'delivered');
}

function assertOutcomeUnknown(result) {
  assert.deepEqual(result.body, {
    status: 'nonRetryableError',
    message: 'delivery outcome is unknown',
  });
}

function postedMessage(request, ts) {
  return {
    ok: true,
    channel: request.channel,
    ts,
    message: { thread_ts: request.thread_ts },
  };
}

function slackApp({ members = [...SLACK_USERS, SLACK_BOT], postMessage, ...overrides } = {}) {
  const listeners = new Map();
  const posts = [];
  const send = postMessage ?? (async (request) => postedMessage(request, '1700000000.000200'));
  const room = {
    id: SLACK_ROOM,
    is_private: true,
    is_im: false,
    is_mpim: false,
    is_archived: false,
    is_shared: false,
    is_ext_shared: false,
    is_org_shared: false,
    is_pending_ext_shared: false,
  };
  return {
    listeners,
    posts,
    receiver: { signatureVerification: true, processBeforeResponse: true },
    emit: (body) => listeners.get('app_mention')({ body, event: body.event }),
    event: (name, listener) => listeners.set(name, listener),
    client: {
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      conversations: {
        info: async () => ({ ok: true, channel: room }),
        members: async () => ({ ok: true, members }),
      },
      chat: {
        postMessage: (request) => {
          posts.push(request);
          return send(request);
        },
      },
    },
    ...overrides,
  };
}

function slackMention() {
  return {
    type: 'event_callback',
    team_id: SLACK_TEAM,
    api_app_id: SLACK_APP,
    event: {
      type: 'app_mention',
      team: SLACK_TEAM,
      channel: SLACK_ROOM,
      user: SLACK_USERS[0],
      ts: `${Math.floor(Date.now() / 1000)}.000100`,
      text: `<@${SLACK_BOT}> check the build`,
    },
  };
}

function slackChat(options, app, overrides = {}) {
  return createSlackChat({
    app,
    teamId: SLACK_TEAM,
    appId: SLACK_APP,
    botUserId: SLACK_BOT,
    channelId: SLACK_ROOM,
    allowedUserIds: SLACK_USERS,
    ...options,
    ...overrides,
  });
}

test('Slack messages reach Orka and one checked reply returns to the thread', async (t) => {
  const { options, orka, start } = await fixture(t);
  const app = slackApp();
  const deliver = await start(slackChat(options, app));
  assert.deepEqual([...app.listeners.keys()], ['app_mention']);
  const body = slackMention();
  await app.emit(body);
  assert.equal(orka.events.length, 1);
  assert.equal(orka.events[0].text, 'check the build');

  const delivery = deliveryFor(orka.events[0]);
  const expected = { status: 200, body: { status: 'delivered', providerMessageId: '1700000000.000200' } };
  assert.deepEqual(await deliver(delivery), expected);
  assert.deepEqual(await deliver(delivery), expected);
  assert.equal(app.posts.length, 1);
  assert.equal(app.posts[0].channel, SLACK_ROOM);
  assert.equal(app.posts[0].thread_ts, body.event.ts);
});

test('a reply without the Orka gate is never sent', async (t) => {
  const { options, orka, start } = await fixture(t);
  const app = slackApp();
  const deliver = await start(slackChat(options, app));
  await app.emit(slackMention());
  assertNotDelivered(await deliver(deliveryFor(orka.events[0], { metadata: undefined })));
  assert.equal(app.posts.length, 0);
});

test('a changed Slack audience blocks the reply', async (t) => {
  const { options, orka, start } = await fixture(t);
  const members = [...SLACK_USERS, SLACK_BOT];
  const app = slackApp({ members });
  const deliver = await start(slackChat(options, app));
  await app.emit(slackMention());
  members.push('U0OTHER');
  assertNotDelivered(await deliver(deliveryFor(orka.events[0])));
  assert.equal(app.posts.length, 0);
});

test('a failed Orka admission is reported once and accepts provider redelivery', async (t) => {
  const { options, orka, start } = await fixture(t);
  const app = slackApp();
  await start(slackChat(options, app));
  const body = slackMention();
  orka.status = 503;
  await assert.rejects(app.emit(body), (error) => {
    assert.equal(error.message, 'slack_ingest_failed');
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(orka.events.length, 1);
  orka.status = 202;
  await app.emit(body);
  assert.equal(orka.events.length, 2);
  assert.equal(orka.events[1].externalEventId, orka.events[0].externalEventId);
});

test('a definite Slack rejection hides its cause and permits redelivery', async (t) => {
  const { options, orka, start } = await fixture(t);
  let limited = true;
  const app = slackApp({
    postMessage: async (request) => {
      if (limited) {
        throw Object.assign(new Error('synthetic provider detail'), {
          code: 'slack_webapi_rate_limited_error',
        });
      }
      return postedMessage(request, '1700000000.000400');
    },
  });
  const deliver = await start(slackChat(options, app));
  await app.emit(slackMention());
  const delivery = deliveryFor(orka.events[0]);
  const rejected = await deliver(delivery);
  assertNotDelivered(rejected);
  assert.equal(JSON.stringify(rejected.body).includes('synthetic provider detail'), false);
  limited = false;
  assert.deepEqual((await deliver(delivery)).body, {
    status: 'delivered',
    providerMessageId: '1700000000.000400',
  });
  assert.equal(app.posts.length, 2);
});

for (const [name, postMessage] of Object.entries({
  'a failed': async () => { throw new Error('synthetic provider detail'); },
  'a stalled': () => new Promise(() => {}),
  'an unavailable': async () => ({ ok: false, error: 'synthetic provider detail' }),
  'an unreadable': async () => ({ ok: true, detail: 'synthetic provider detail' }),
})) {
  test(`${name} Slack send stays ambiguous and is not repeated`, async (t) => {
    const { options, orka, start } = await fixture(t);
    const app = slackApp({ postMessage });
    const deliver = await start(slackChat(options, app, { sendTimeoutMs: 50 }));
    await app.emit(slackMention());
    const delivery = deliveryFor(orka.events[0]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await deliver(delivery);
      assertNotDelivered(result);
      assert.equal(JSON.stringify(result.body).includes('synthetic provider detail'), false);
    }
    assert.equal(app.posts.length, 1);
  });
}

test('close waits for the active send and keeps its receipt', async (t) => {
  const { options, orka, start } = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const app = slackApp({
    postMessage: async (request) => {
      entered.resolve();
      await release.promise;
      return postedMessage(request, '1700000000.000300');
    },
  });
  const host = slackChat(options, app);
  const deliver = await start(host);
  await app.emit(slackMention());
  const delivery = deliveryFor(orka.events[0]);
  const pending = deliver(delivery);
  await entered.promise;

  let closed = false;
  const closing = host.close().then(() => { closed = true; });
  await delay(50);
  assert.equal(closed, false);
  await assert.rejects(app.emit(slackMention()), { message: 'slack_ingest_failed' });
  assert.equal(orka.events.length, 1);
  release.resolve();
  const receipt = { status: 'delivered', providerMessageId: '1700000000.000300' };
  assert.deepEqual((await pending).body, receipt);
  await closing;
  await host.close();
  await assert.rejects(host.listen({ loopback: true, port: 0 }), { message: 'chat_host_closed' });

  const restarted = slackApp();
  const redeliver = await start(slackChat(options, restarted));
  assert.deepEqual((await redeliver(delivery)).body, receipt);
  assert.equal(restarted.posts.length, 0);
});

for (const [name, settle] of Object.entries({
  accepted: (release) => release.resolve(),
  rejected: (release) => release.reject(Object.assign(new Error('synthetic provider detail'), {
    code: 'slack_webapi_rate_limited_error',
  })),
})) {
  test(`close waits for a timed-out send that is later ${name} and never repeats it`, async (t) => {
    const { options, orka, start } = await fixture(t);
    const release = Promise.withResolvers();
    const app = slackApp({
      postMessage: async (request) => {
        await release.promise;
        return postedMessage(request, '1700000000.000500');
      },
    });
    const host = slackChat(options, app, { sendTimeoutMs: 50 });
    const deliver = await start(host);
    await app.emit(slackMention());
    const delivery = deliveryFor(orka.events[0]);
    assertOutcomeUnknown(await deliver(delivery));

    let closed = false;
    const closing = host.close().then(() => { closed = true; });
    await delay(50);
    assert.equal(closed, false);
    settle(release);
    await Promise.race([closing, delay(500)]);
    assert.equal(closed, true);
    assert.equal(app.posts.length, 1);

    const restarted = slackApp();
    const redeliver = await start(slackChat(options, restarted));
    const replay = await redeliver(delivery);
    if (name === 'accepted') {
      assert.deepEqual(replay.body, { status: 'delivered', providerMessageId: '1700000000.000500' });
    } else {
      assertOutcomeUnknown(replay);
    }
    assert.equal(restarted.posts.length, 0);
  });
}

test('close stops waiting for a send that never settles', async (t) => {
  const { options, orka, start } = await fixture(t);
  const app = slackApp({ postMessage: () => new Promise(() => {}) });
  const host = slackChat(options, app, { sendTimeoutMs: 50 });
  const deliver = await start(host);
  await app.emit(slackMention());
  assertOutcomeUnknown(await deliver(deliveryFor(orka.events[0])));

  let closed = false;
  const closing = host.close().then(() => { closed = true; });
  await delay(50);
  assert.equal(closed, false);
  await Promise.race([closing, delay(5_000, undefined, { ref: false })]);
  assert.equal(closed, true);
});

test('unsettled sends are capped and a refused send can be redelivered', async (t) => {
  const limit = 128;
  const { options, orka, start } = await fixture(t);
  const release = Promise.withResolvers();
  const app = slackApp({
    postMessage: async (request) => {
      await release.promise;
      return postedMessage(request, '1700000000.000600');
    },
  });
  const deliver = await start(slackChat(options, app, { sendTimeoutMs: 10 }));
  const deliveries = [];
  for (let index = 0; index <= limit; index += 1) {
    const body = slackMention();
    body.event.ts = `${Math.floor(Date.now() / 1000)}.${String(index).padStart(6, '0')}`;
    await app.emit(body);
    const id = `gdl-synthetic-${index}`;
    deliveries.push(deliveryFor(orka.events[index], { deliveryId: id, idempotencyId: id }));
  }
  const refused = deliveries.pop();
  for (const delivery of deliveries) assertOutcomeUnknown(await deliver(delivery));
  assert.equal(app.posts.length, limit);

  assert.deepEqual((await deliver(refused)).body, {
    status: 'retryableError',
    message: 'provider is unavailable',
  });
  assert.equal(app.posts.length, limit);

  release.resolve();
  assert.deepEqual((await deliver(refused)).body, {
    status: 'delivered',
    providerMessageId: '1700000000.000600',
  });
  assert.deepEqual((await deliver(deliveries[0])).body, {
    status: 'delivered',
    providerMessageId: '1700000000.000600',
  });
  assert.equal(app.posts.length, limit + 1);
});

test('close works before listen and stops ingestion', async (t) => {
  const { options, orka, track } = await fixture(t);
  const app = slackApp();
  await track(slackChat(options, app)).close();
  await assert.rejects(app.emit(slackMention()), { message: 'slack_ingest_failed' });
  assert.equal(orka.events.length, 0);
});

test('Slack configuration that could retry or skip authentication is refused', async (t) => {
  const { options } = await fixture(t);
  const { client } = slackApp();
  const cases = [
    [slackApp({ client: { ...client, retryConfig: undefined } })],
    [slackApp({ client: { ...client, retryConfig: { retries: 1 } } })],
    [slackApp({ client: { ...client, rejectRateLimitedCalls: false } })],
    [slackApp({ receiver: undefined })],
    [slackApp({ receiver: { signatureVerification: true } })],
    [slackApp({ hasCustomErrorHandler: true })],
    [slackApp({ receiver: { signatureVerification: false } })],
    [slackApp({ receiver: { processBeforeResponse: false } })],
    [slackApp(), { allowedUserIds: [] }],
    [slackApp(), { sendTimeoutMs: 0 }],
    [slackApp(), { sendTimeoutMs: 15_001 }],
    [slackApp(), { transport: { ...options.transport, namespace: '../other' } }],
  ];
  for (const [app, overrides] of cases) {
    assert.throws(() => slackChat(options, app, overrides), TypeError);
    assert.equal(app.listeners.size, 0);
  }
  assert.equal(existsSync(options.ledgerFile), false);
  assert.throws(() => slackChat(options, slackApp({ event: undefined })), TypeError);
});

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  let length = [0x82, body.length >> 8, body.length & 0xff];
  if (body.length < 128) length = [body.length];
  else if (body.length < 256) length = [0x81, body.length];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

function syntheticCertificate() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const algorithm = der(0x30, Buffer.from('06082a8648ce3d040302', 'hex'));
  const name = der(0x30, der(0x31, der(
    0x30,
    Buffer.from('0603550403', 'hex'),
    der(0x0c, Buffer.from('synthetic')),
  )));
  const time = (offsetMs) => der(0x17, Buffer.from(
    `${new Date(Date.now() + offsetMs).toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`,
  ));
  const addresses = der(0x30, der(0x87, Buffer.from([127, 0, 0, 1])));
  const certificateBody = der(
    0x30,
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    algorithm,
    name,
    der(0x30, time(-86_400_000), time(86_400_000)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, der(0x30, der(0x30, Buffer.from('0603551d11', 'hex'), der(0x04, addresses)))),
  );
  const signature = sign('sha256', certificateBody, privateKey);
  const certificate = der(0x30, certificateBody, algorithm, der(0x03, Buffer.from([0]), signature));
  const lines = certificate.toString('base64').match(/.{1,64}/g).join('\n');
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`,
  };
}

test('listen serves verified TLS and refuses implicit plaintext', async (t) => {
  const { options, token, track } = await fixture(t);
  const host = track(slackChat(options, slackApp()));
  const tls = syntheticCertificate();
  const refused = [
    undefined,
    { port: 0 },
    { port: 0, tls: {} },
    { port: 0, tls: { cert: tls.cert } },
    { port: 0, tls, loopback: true },
    { port: 0, host: '0.0.0.0', loopback: true },
    { port: 0, loopback: 'true' },
    { port: 65_536, tls },
    { tls },
  ];
  for (const value of refused) {
    await assert.rejects(host.listen(value), TypeError);
  }
  const { port } = await host.listen({ tls, host: '127.0.0.1', port: 0 });
  await assert.rejects(host.listen({ loopback: true, port: 0 }), {
    message: 'chat_host_already_listening',
  });
  const request = { port, path: '/v1/health', headers: { Authorization: `Bearer ${token}` } };
  assert.deepEqual(await call({ ...request, ca: tls.cert }, undefined, https), {
    status: 200,
    body: { status: 'ok' },
  });
  await assert.rejects(call(request, undefined, https));
  await assert.rejects(call(request));
});

test('pinned Bolt HTTP receiver and Web API support checked mode without a workspace connection', async (t) => {
  const { default: bolt } = await import('@slack/bolt');
  const { WebClient } = await import('@slack/web-api');
  const { options } = await fixture(t);
  const app = new bolt.App({
    signingSecret: randomBytes(32).toString('hex'),
    processBeforeResponse: true,
    authorize: async () => ({ botId: 'B0TEST', botUserId: SLACK_BOT }),
  });
  const client = new WebClient(undefined, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 1200 });
  const host = slackChat(options, app, { client });
  t.after(() => host.close());
  app.error(async () => {});
  await assert.rejects(host.listen({ loopback: true, port: 0 }), TypeError);
});

test('shutdown closes a connection with an unfinished request body', async (t) => {
  const { options, token, track } = await fixture(t);
  options.transport.timeoutMs = 10_000;
  const host = track(slackChat(options, slackApp()));
  const { address, port } = await host.listen({ loopback: true, port: 0 });
  const request = http.request({
    host: address, port, agent: false, path: '/v1/deliveries', method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Length': 64,
      Expect: '100-continue',
    },
  });
  const closed = new Promise((resolve) => request.once('close', resolve));
  request.on('error', () => {});
  try {
    const ready = once(request, 'continue');
    request.flushHeaders();
    await ready;
    request.write('{');
    const finished = Promise.all([host.close(), closed]).then(() => true);
    assert.equal(await Promise.race([finished, delay(5000, false, { ref: false })]), true);
  } finally {
    request.destroy();
  }
});
