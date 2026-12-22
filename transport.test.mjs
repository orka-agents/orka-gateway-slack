import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';

import { capabilities, health, receipt } from './protocol.mjs';
import { createTransport } from './transport.mjs';

const EVENT_TEXT = 'synthetic question';
const DELIVERY_TEXT = 'synthetic answer';
const MAX_REQUEST_BYTES = 256 * 1024;

const opaque = (value) => createHash('sha256').update(value).digest('hex');
const syntheticToken = () => randomBytes(24).toString('hex');

function syntheticEvent(overrides = {}) {
  return Object.freeze({
    protocolVersion: 'orka.gateway.v1',
    externalEventId: opaque('event'),
    eventType: 'text',
    accountId: 'synthetic-account',
    contextId: 'synthetic-room',
    threadId: 'synthetic-thread',
    sender: Object.freeze({ id: 'synthetic-sender' }),
    text: EVENT_TEXT,
    replyTarget: opaque('reply'),
    occurredAt: new Date().toISOString(),
    ...overrides,
  });
}

function syntheticDelivery(overrides = {}) {
  return {
    protocolVersion: 'orka.gateway.v1',
    deliveryId: 'synthetic-delivery',
    idempotencyId: 'synthetic-delivery',
    originatingEventId: 'synthetic-event',
    kind: 'final',
    accountId: 'synthetic-account',
    contextId: 'synthetic-room',
    threadId: 'synthetic-thread',
    replyTarget: opaque('reply'),
    text: DELIVERY_TEXT,
    ...overrides,
  };
}

async function listen(t, listener) {
  const server = http.createServer(listener);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function credentials(t) {
  const directory = await mkdtemp(join(tmpdir(), 'chat-transport-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inbound = syntheticToken();
  const outbound = syntheticToken();
  const inboundTokenFile = join(directory, 'inbound');
  const outboundTokenFile = join(directory, 'outbound');
  await writeFile(inboundTokenFile, `${inbound}\n`);
  await writeFile(outboundTokenFile, `${outbound}\n`);
  return { directory, inbound, outbound, inboundTokenFile, outboundTokenFile };
}

function transportFor(files, origin, overrides = {}) {
  return createTransport({
    origin,
    namespace: 'synthetic',
    gateway: 'chat',
    inboundTokenFile: files.inboundTokenFile,
    outboundTokenFile: files.outboundTokenFile,
    allowInsecureLoopback: true,
    ...overrides,
  });
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  response.end(typeof value === 'string' ? value : JSON.stringify(value));
}

async function orka(t, respond) {
  const requests = [];
  const origin = await listen(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      body: Buffer.concat(chunks).toString(),
    });
    respond(response, requests.length);
  });
  return { origin, requests };
}

function call(origin, path, { method = 'GET', token, headers = {}, body, finish = true } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${origin}${path}`, {
      method,
      agent: false,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    });
    request.on('error', reject);
    request.on('response', async (response) => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString();
        resolve({ status: response.statusCode, headers: response.headers, text });
        request.destroy();
      } catch (error) {
        reject(error);
      }
    });
    if (finish) request.end(body);
    else request.write(body);
  });
}

function post(origin, token, body, headers = {}) {
  return call(origin, '/v1/deliveries', {
    method: 'POST',
    token,
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
}

async function captureFailure(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return assert.fail('expected a rejection');
}

function assertOpaque(value, secrets) {
  const rendered = typeof value === 'string' ? value : inspect(value, { depth: 10, showHidden: true });
  for (const secret of secrets) assert.equal(rendered.includes(secret), false);
}

test('postEvent posts to the pinned route and returns each durable status', async (t) => {
  const files = await credentials(t);
  const statuses = ['accepted', 'duplicate', 'rejected', 'deadLettered'];
  const { origin, requests } = await orka(t, (response, count) => {
    sendJson(response, 202, { status: statuses[count - 1], eventId: 'gev-synthetic', state: 'Queued' });
  });
  const transport = transportFor(files, origin);
  const event = syntheticEvent();
  for (const status of statuses) {
    const result = await transport.postEvent(event);
    assert.deepEqual(result, { status, eventId: 'gev-synthetic', state: 'Queued' });
    assert.equal(Object.isFrozen(result), true);
  }
  assert.equal(requests.length, statuses.length);
  for (const request of requests) {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/api/v1/gateways/synthetic/chat/events');
    assert.equal(request.authorization, `Bearer ${files.inbound}`);
    assert.deepEqual(JSON.parse(request.body), JSON.parse(JSON.stringify(event)));
  }
});

test('postEvent rereads a rotated credential', async (t) => {
  const files = await credentials(t);
  const { origin, requests } = await orka(t, (response) => {
    sendJson(response, 202, { status: 'accepted', eventId: 'gev-synthetic', state: 'Queued' });
  });
  const transport = transportFor(files, origin);
  await transport.postEvent(syntheticEvent());
  const rotated = syntheticToken();
  await writeFile(files.inboundTokenFile, rotated);
  await transport.postEvent(syntheticEvent());
  assert.deepEqual(requests.map((request) => request.authorization), [
    `Bearer ${files.inbound}`, `Bearer ${rotated}`,
  ]);
});

test('postEvent never follows redirects', async (t) => {
  const files = await credentials(t);
  const target = await orka(t, (response) => sendJson(response, 202, {}));
  for (const status of [301, 302, 303, 307, 308]) {
    const { origin, requests } = await orka(t, (response) => {
      sendJson(response, status, {}, { Location: `${target.origin}/elsewhere` });
    });
    const error = await captureFailure(transportFor(files, origin).postEvent(syntheticEvent()));
    assert.equal(error.code, 'http_status');
    assert.equal(error.httpStatus, status);
    assert.equal(error.retryable, false);
    assert.equal(requests.length, 1);
  }
  assert.equal(target.requests.length, 0);
});

test('postEvent classifies HTTP failures without exposing request data', async (t) => {
  const files = await credentials(t);
  const cases = [
    [200, false], [400, false], [404, false], [409, false], [413, false],
    [401, true], [403, true], [408, true], [429, true], [500, true], [503, true],
  ];
  for (const [status, retryable] of cases) {
    const { origin, requests } = await orka(t, (response) => {
      sendJson(response, status, { error: `${files.inbound} ${EVENT_TEXT}` });
    });
    const error = await captureFailure(transportFor(files, origin).postEvent(syntheticEvent()));
    assert.equal(error.code, 'http_status');
    assert.equal(error.httpStatus, status);
    assert.equal(error.retryable, retryable);
    assert.equal(requests.length, 1);
    assertOpaque(error, [files.inbound, EVENT_TEXT, origin, files.directory]);
  }
});

test('postEvent rejects malformed acknowledgements', async (t) => {
  const files = await credentials(t);
  const valid = { status: 'accepted', eventId: 'gev-synthetic', state: 'Queued' };
  const cases = [
    ['', {}],
    ['null', {}],
    ['[]', {}],
    [`${JSON.stringify(valid)} {}`, {}],
    [{ ...valid, status: 'delivered' }, {}],
    [{ ...valid, eventId: '' }, {}],
    [{ ...valid, eventId: ' gev-synthetic' }, {}],
    [{ ...valid, eventId: 'gev-synthetic ' }, {}],
    [{ ...valid, eventId: '\ud800' }, {}],
    [{ ...valid, eventId: 'x'.repeat(257) }, {}],
    [{ ...valid, eventId: 'line\nbreak' }, {}],
    [{ status: 'accepted', state: 'Queued' }, {}],
    [{ status: 'accepted', eventId: 'gev-synthetic' }, {}],
    [{ ...valid, message: 7 }, {}],
    [{ ...valid, extra: true }, {}],
    [{ ...valid, message: 'x'.repeat(64 * 1024) }, {}],
    [valid, { 'Content-Type': 'text/plain' }],
    [valid, { 'Content-Encoding': 'gzip' }],
  ];
  for (const [body, headers] of cases) {
    const { origin } = await orka(t, (response) => sendJson(response, 202, body, headers));
    const error = await captureFailure(transportFor(files, origin).postEvent(syntheticEvent()));
    assert.equal(error.code, 'invalid_response');
    assert.equal(error.retryable, true);
  }
});

test('postEvent treats a truncated acknowledgement as a network failure', async (t) => {
  const files = await credentials(t);
  const { origin } = await orka(t, (response) => {
    response.writeHead(202, { 'Content-Type': 'application/json', 'Content-Length': 500 });
    response.write('{"status":');
    setTimeout(() => response.destroy(), 20);
  });
  const error = await captureFailure(transportFor(files, origin).postEvent(syntheticEvent()));
  assert.equal(error.code, 'network');
  assert.equal(error.retryable, true);
});

test('postEvent bounds the complete exchange', async (t) => {
  const files = await credentials(t);
  const responders = [
    ignoreResponse,
    (response) => {
      response.writeHead(202, { 'Content-Type': 'application/json' });
      response.write('{');
    },
  ];
  for (const respond of responders) {
    const { origin, requests } = await orka(t, respond);
    const error = await captureFailure(
      transportFor(files, origin, { timeoutMs: 200 }).postEvent(syntheticEvent()),
    );
    assert.equal(error.code, 'timeout');
    assert.equal(error.retryable, true);
    assert.equal(requests.length, 1);
  }
});

function ignoreResponse() {}

test('postEvent fails closed before sending when its inputs are unusable', async (t) => {
  const files = await credentials(t);
  const { origin, requests } = await orka(t, (response) => {
    sendJson(response, 202, { status: 'accepted', eventId: 'gev-synthetic', state: 'Queued' });
  });
  const invalid = await captureFailure(transportFor(files, origin).postEvent(syntheticEvent({ text: '' })));
  assert.equal(invalid.code, 'invalid_event');
  assert.equal(invalid.retryable, false);

  for (const content of ['', ' \n', 'two words', 'line\nbreak', 'café', 'x'.repeat(9000)]) {
    await writeFile(files.inboundTokenFile, content);
    const error = await captureFailure(transportFor(files, origin).postEvent(syntheticEvent()));
    assert.equal(error.code, 'credential_unavailable');
    assertOpaque(error, [files.directory]);
  }
  for (const inboundTokenFile of [files.directory, join(files.directory, 'missing')]) {
    const error = await captureFailure(
      transportFor(files, origin, { inboundTokenFile }).postEvent(syntheticEvent()),
    );
    assert.equal(error.code, 'credential_unavailable');
    assertOpaque(error, [files.directory]);
  }
  assert.equal(requests.length, 0);
});

test('postEvent refuses an unusable certificate authority and plaintext peers', async (t) => {
  const files = await credentials(t);
  const { origin, requests } = await orka(t, (response) => sendJson(response, 202, {}));
  const secureOrigin = origin.replace('http:', 'https:');
  const caFile = join(files.directory, 'ca');
  const broken = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
  for (const content of ['', 'synthetic', broken]) {
    await writeFile(caFile, content);
    const error = await captureFailure(
      transportFor(files, secureOrigin, { caFile }).postEvent(syntheticEvent()),
    );
    assert.equal(error.code, 'ca_unavailable');
  }
  const error = await captureFailure(transportFor(files, secureOrigin).postEvent(syntheticEvent()));
  assert.equal(error.code, 'network');
  assertOpaque(error, [files.inbound, secureOrigin]);
  assert.equal(requests.length, 0);
});

test('createTransport rejects unsafe configuration', async (t) => {
  const files = await credentials(t);
  const base = {
    origin: 'https://orka.example.test',
    namespace: 'synthetic',
    gateway: 'chat',
    inboundTokenFile: files.inboundTokenFile,
    outboundTokenFile: files.outboundTokenFile,
  };
  assert.equal(Object.isFrozen(createTransport(base)), true);
  const invalid = [
    { origin: undefined },
    { origin: 'not a url' },
    { origin: 'http://orka.example.test' },
    { origin: 'http://127.0.0.1:8080' },
    { origin: 'http://orka.example.test', allowInsecureLoopback: true },
    { origin: 'http://localhost:8080', allowInsecureLoopback: true },
    { origin: 'ftp://127.0.0.1', allowInsecureLoopback: true },
    { origin: 'https://' + 'example-user' + '@orka.example.test' },
    { origin: 'https://orka.example.test/path' },
    { origin: 'https://orka.example.test/?query=1' },
    { origin: 'https://orka.example.test/#fragment' },
    { namespace: '../other' },
    { namespace: 'a'.repeat(64) },
    { gateway: 'chat/events' },
    { gateway: 'Chat' },
    { gateway: undefined },
    { inboundTokenFile: 'relative' },
    { outboundTokenFile: undefined },
    { outboundTokenFile: files.inboundTokenFile },
    { caFile: 'relative' },
    { allowInsecureLoopback: 'true' },
    { timeoutMs: 0 },
    { timeoutMs: 1.5 },
    { timeoutMs: 60_001 },
  ];
  for (const overrides of invalid) {
    assert.throws(() => createTransport({ ...base, ...overrides }), TypeError);
  }
  assert.throws(() => createTransport(), TypeError);
  assert.throws(() => createTransport(base).handler(), TypeError);
});

async function adapter(t, deliver, overrides = {}) {
  const files = await credentials(t);
  const transport = transportFor(files, 'https://orka.example.test', overrides);
  const origin = await listen(t, transport.handler(deliver));
  return { ...files, origin };
}

test('handler authenticates every route before doing any work', async (t) => {
  let calls = 0;
  const { origin, inbound, outbound } = await adapter(t, async () => {
    calls += 1;
    return receipt('delivered', 'synthetic-message');
  });
  const body = JSON.stringify(syntheticDelivery());
  const credentialsToReject = [
    {},
    { Authorization: `Bearer ${inbound}` },
    { Authorization: `Bearer ${outbound}-invalid` },
    { Authorization: `Basic ${outbound}` },
    { Authorization: outbound },
    { Authorization: [`Bearer ${outbound}`, `Bearer ${outbound}`] },
  ];
  for (const headers of credentialsToReject) {
    const results = [
      await call(origin, '/v1/health', { headers }),
      await call(origin, '/v1/capabilities', { headers }),
      await call(origin, '/unknown', { headers }),
      await call(origin, '/v1/deliveries', {
        method: 'POST', body, headers: { 'Content-Type': 'application/json', ...headers },
      }),
    ];
    for (const result of results) {
      assert.equal(result.status, 401);
      assert.deepEqual(JSON.parse(result.text), { error: 'unauthorized' });
      assertOpaque(result.text, [inbound, outbound]);
    }
  }
  assert.equal(calls, 0);
});

test('handler rereads a rotated credential and fails closed without one', async (t) => {
  const { origin, outbound, outboundTokenFile } = await adapter(t, async () => {});
  assert.equal((await call(origin, '/v1/health', { token: outbound })).status, 200);
  const rotated = syntheticToken();
  await writeFile(outboundTokenFile, rotated);
  assert.equal((await call(origin, '/v1/health', { token: outbound })).status, 401);
  assert.equal((await call(origin, '/v1/health', { token: rotated })).status, 200);
  await rm(outboundTokenFile);
  const unavailable = await call(origin, '/v1/health', { token: rotated });
  assert.equal(unavailable.status, 503);
  assert.deepEqual(JSON.parse(unavailable.text), { error: 'unavailable' });
});

test('handler serves health and capabilities on exact routes only', async (t) => {
  const { origin, outbound: token } = await adapter(t, async () => {});
  const healthResult = await call(origin, '/v1/health', { token });
  assert.equal(healthResult.status, 200);
  assert.equal(healthResult.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(healthResult.text), JSON.parse(JSON.stringify(health())));
  const capabilitiesResult = await call(origin, '/v1/capabilities', { token });
  assert.equal(capabilitiesResult.status, 200);
  assert.deepEqual(JSON.parse(capabilitiesResult.text), JSON.parse(JSON.stringify(capabilities())));

  for (const path of ['/', '/v1/health/', '/v1/health?x=1', '/v1//health', '/V1/health', '/v1/events']) {
    assert.equal((await call(origin, path, { token })).status, 404);
  }
  const wrongMethod = await call(origin, '/v1/deliveries', { token });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, 'POST');
  assert.equal((await call(origin, '/v1/health', { token, method: 'POST' })).status, 405);
});

test('handler passes a parsed delivery on and returns its receipt', async (t) => {
  const received = [];
  const receipts = [
    receipt('delivered', 'synthetic-message'),
    receipt('retryableError', undefined, 'provider_unavailable'),
    receipt('nonRetryableError', undefined, 'unsupported_target'),
  ];
  const { origin, outbound } = await adapter(t, async (delivery) => {
    received.push(delivery);
    return receipts[received.length - 1];
  });
  const delivery = syntheticDelivery();
  const expected = [
    { status: 'delivered', providerMessageId: 'synthetic-message' },
    { status: 'retryableError', message: 'provider is unavailable' },
    { status: 'nonRetryableError', message: 'delivery target is unsupported' },
  ];
  for (const body of expected) {
    const result = await post(origin, outbound, JSON.stringify(delivery));
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.text), body);
  }
  assert.equal(received.length, expected.length);
  for (const value of received) {
    assert.equal(value.deliveryId, delivery.deliveryId);
    assert.equal(value.replyTarget, delivery.replyTarget);
    assert.equal(value.text, delivery.text);
  }
});

test('handler rejects unusable delivery requests without delivering', async (t) => {
  let calls = 0;
  const { origin, outbound } = await adapter(t, async () => {
    calls += 1;
    return receipt('delivered', 'synthetic-message');
  });
  const valid = JSON.stringify(syntheticDelivery());
  const cases = [
    [400, '', {}],
    [400, '{', {}],
    [400, `${valid}{}`, {}],
    [400, JSON.stringify({ ...syntheticDelivery(), unknown: true }), {}],
    [400, JSON.stringify(syntheticDelivery({ protocolVersion: 'orka.gateway.v2' })), {}],
    [413, valid.padEnd(MAX_REQUEST_BYTES + 1, ' '), {}],
    [415, valid, { 'Content-Type': 'text/plain' }],
    [415, valid, { 'Content-Encoding': 'gzip' }],
  ];
  for (const [status, body, headers] of cases) {
    const result = await post(origin, outbound, body, headers);
    assert.equal(result.status, status);
    assertOpaque(result.text, [outbound, DELIVERY_TEXT]);
  }
  assert.equal(calls, 0);
});

test('handler bounds a stalled delivery body', async (t) => {
  let calls = 0;
  const { origin, outbound } = await adapter(t, async () => {
    calls += 1;
  }, { timeoutMs: 200 });
  const result = await call(origin, '/v1/deliveries', {
    method: 'POST',
    token: outbound,
    headers: { 'Content-Type': 'application/json' },
    body: '{',
    finish: false,
  });
  assert.equal(result.status, 408);
  assert.equal(result.headers.connection, 'close');
  assert.equal(calls, 0);
});

test('handler hides delivery failures and invalid receipts', async (t) => {
  const secret = 'synthetic-provider-detail';
  const outcomes = [
    () => { throw new Error(secret); },
    async () => { throw new Error(secret); },
    async () => undefined,
    async () => ({ status: 'sent', providerMessageId: secret }),
    async () => ({ status: 'delivered' }),
    async () => ({ status: 'delivered', providerMessageId: ' padded ' }),
    async () => ({ status: 'delivered', providerMessageId: '\ud800' }),
    async () => ({ status: 'delivered', providerMessageId: `${secret}\n` }),
    async () => ({ status: 'retryableError', message: secret.repeat(100) }),
  ];
  let next;
  const { origin, outbound } = await adapter(t, (delivery) => next(delivery));
  const body = JSON.stringify(syntheticDelivery());
  for (const outcome of outcomes) {
    next = outcome;
    const result = await post(origin, outbound, body);
    assert.equal(result.status, 503);
    assert.deepEqual(JSON.parse(result.text), { error: 'unavailable' });
  }
  next = async () => ({ status: 'delivered', providerMessageId: 'synthetic-message', detail: secret });
  const result = await post(origin, outbound, body);
  assert.equal(result.status, 200);
  assertOpaque(result.text, [secret, outbound]);
});
