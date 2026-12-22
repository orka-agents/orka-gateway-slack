import { once } from 'node:events';
import http from 'node:http';
import https from 'node:https';

import { createChat } from './chat.mjs';
import { Ledger } from './ledger.mjs';
import { createSlackAdapter, registerSlack } from './slack.mjs';
import { createTransport } from './transport.mjs';

const LOOPBACK_ADDRESS = '127.0.0.1';
const AUDIENCE_TIMEOUT_MS = 1_200;
const SEND_TIMEOUT_MS = 8_000;
const MAX_TIMEOUT_MS = 15_000;
const CLOSE_GRACE_MS = 1_000;
const MAX_OUTSTANDING_SENDS = 128;
const HTTP_LIMITS = Object.freeze({ headersTimeout: 10_000, requestTimeout: 60_000 });
const TLS_LIMITS = Object.freeze({ ...HTTP_LIMITS, handshakeTimeout: 10_000 });

function ignore() {}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireFunction(value, name) {
  if (typeof value !== 'function') throw new TypeError(`${name} must be a function`);
}

function requireTimeout(value, name) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new TypeError(`${name} must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
}

async function withDeadline(operation, timeoutMs, message, onLateSuccess) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (onLateSuccess) operation.then(onLateSuccess).catch(ignore);
      reject(new Error(message));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, expired]);
  } finally {
    clearTimeout(timer);
  }
}

function createOperations() {
  const active = new Set();
  let stopped = false;

  function guard(operation) {
    return async (...values) => {
      if (stopped) throw new Error('chat_host_closed');
      const running = Promise.resolve().then(() => operation(...values));
      const settled = running.then(ignore, ignore);
      active.add(settled);
      try {
        return await running;
      } finally {
        active.delete(settled);
      }
    };
  }

  function stop() {
    stopped = true;
  }

  async function drain() {
    while (active.size > 0) await Promise.all(active);
  }

  return Object.freeze({ guard, stop, drain });
}

function createSends(limit) {
  const outstanding = new Set();

  function track(send) {
    if (outstanding.size >= limit) {
      throw Object.assign(new Error('slack_send_capacity'), { definitelyNotSent: true });
    }
    const running = send();
    const forget = () => { outstanding.delete(running); };
    outstanding.add(running);
    running.then(forget, forget);
    return running;
  }

  async function drain(graceMs) {
    await withDeadline(Promise.allSettled(outstanding), graceMs, 'slack_send_unsettled').catch(ignore);
  }

  return Object.freeze({ track, drain });
}

function createServer(options, handler) {
  const { loopback = false, tls, host, port } = options ?? {};
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new TypeError('port must be an integer from 0 to 65535');
  }
  if (loopback === true) {
    if (tls !== undefined || host !== undefined) {
      throw new TypeError('a loopback listener accepts only a port');
    }
    return { server: http.createServer(HTTP_LIMITS, handler), host: LOOPBACK_ADDRESS, port };
  }
  if (loopback !== false) throw new TypeError('loopback must be a boolean');
  if (host !== undefined && (typeof host !== 'string' || host === '')) {
    throw new TypeError('host is invalid');
  }
  if (!isRecord(tls) || (!tls.pfx && !(tls.key && tls.cert))) {
    throw new TypeError('listen requires a TLS key and certificate or explicit loopback');
  }
  const minVersion = tls.minVersion === 'TLSv1.3' ? 'TLSv1.3' : 'TLSv1.2';
  return { server: https.createServer({ ...TLS_LIMITS, ...tls, minVersion }, handler), host, port };
}

function createHost({ adapter, sends, transport: transportOptions, ledgerFile, blockedTerms, register, verify }) {
  const operations = createOperations();
  const transport = createTransport(transportOptions);
  const ledger = new Ledger(ledgerFile);
  let handler;
  try {
    const chat = createChat({
      adapter,
      transport: Object.freeze({
        postEvent: transport.postEvent,
        handler: (deliver) => transport.handler(operations.guard(deliver)),
      }),
      ledger,
      blockedTerms,
    });
    handler = chat.handler;
    requireFunction(handler, 'chat handler');
    register(operations.guard(chat.ingest));
  } catch (error) {
    operations.stop();
    ledger.close();
    throw error;
  }

  let server = null;
  let opening = null;
  let closing = null;

  async function open(options) {
    verify();
    const { server: candidate, host, port } = createServer(options, handler);
    candidate.listen({ host, port });
    await once(candidate, 'listening');
    server = candidate;
    const bound = candidate.address();
    return Object.freeze({ address: bound.address, port: bound.port });
  }

  async function listen(options) {
    if (closing !== null) throw new Error('chat_host_closed');
    if (opening !== null) throw new Error('chat_host_already_listening');
    opening = open(options);
    try {
      return await opening;
    } catch (error) {
      opening = null;
      throw error;
    }
  }

  async function shutDown() {
    operations.stop();
    await opening?.catch(ignore);
    const disconnected = server === null
      ? Promise.resolve()
      : new Promise((resolve) => { server.close(resolve); });
    await operations.drain();
    const timer = setTimeout(() => server?.closeAllConnections(), CLOSE_GRACE_MS);
    await sends.drain(CLOSE_GRACE_MS);
    ledger.close();
    await disconnected;
    clearTimeout(timer);
  }

  function close() {
    closing ??= shutDown();
    return closing;
  }

  return Object.freeze({ listen, close });
}

function requireSlackApp(app, client) {
  if (client?.retryConfig?.retries !== 0 || client.rejectRateLimitedCalls !== true) {
    throw new TypeError('slack client must disable retries and reject rate limited calls');
  }
  if (app?.receiver?.signatureVerification !== true) {
    throw new TypeError('slack receiver must verify request signatures');
  }
  if (app?.receiver?.processBeforeResponse !== true || app?.hasCustomErrorHandler === true) {
    throw new TypeError('slack receiver must process events before responding');
  }
}

export function createSlackChat({
  app,
  client = app?.client,
  teamId,
  appId,
  botUserId,
  channelId,
  allowedUserIds,
  transport,
  ledgerFile,
  blockedTerms = [],
  audienceTimeoutMs = AUDIENCE_TIMEOUT_MS,
  sendTimeoutMs = SEND_TIMEOUT_MS,
} = {}) {
  requireTimeout(audienceTimeoutMs, 'audienceTimeoutMs');
  requireTimeout(sendTimeoutMs, 'sendTimeoutMs');
  requireSlackApp(app, client);
  const slack = createSlackAdapter({ teamId, appId, botUserId, channelId, allowedUserIds, client });
  const sends = createSends(MAX_OUTSTANDING_SENDS);
  const adapter = Object.freeze({
    normalize: slack.normalize,
    audience: (event) => withDeadline(slack.audience(event), audienceTimeoutMs, 'slack_audience_unknown'),
    send: async (event, delivery, onLateSuccess) => withDeadline(
      sends.track(() => slack.send(event, delivery)),
      sendTimeoutMs,
      'slack_send_unknown',
      onLateSuccess,
    ),
  });
  return createHost({
    adapter,
    sends,
    transport: { timeoutMs: 1200, ...transport },
    verify: () => requireSlackApp(app, client),
    ledgerFile,
    blockedTerms,
    register: (ingest) => registerSlack(app, ingest),
  });
}
