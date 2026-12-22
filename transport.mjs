import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isAbsolute } from 'node:path';

import { capabilities, encodeEvent, health, parseDelivery } from './protocol.mjs';

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_DISCARD_BYTES = 4 * MAX_REQUEST_BYTES;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_TOKEN_BYTES = 8 * 1024;
const MAX_CA_BYTES = 1024 * 1024;
const MAX_IDENTITY_BYTES = 256;
const MAX_REASON_BYTES = 1024;
const MAX_TIMEOUT_MS = 60_000;

const HEALTH_PATH = '/v1/health';
const CAPABILITIES_PATH = '/v1/capabilities';
const DELIVERIES_PATH = '/v1/deliveries';
const ROUTES = new Map([
  [HEALTH_PATH, 'GET'],
  [CAPABILITIES_PATH, 'GET'],
  [DELIVERIES_PATH, 'POST'],
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);
const INGRESS_STATUSES = new Set(['accepted', 'duplicate', 'rejected', 'deadLettered']);
const INGRESS_FIELDS = new Set(['status', 'eventId', 'state', 'message']);
const DELIVERY_FAILURES = new Set(['retryableError', 'nonRetryableError']);
const RETRYABLE_HTTP_STATUSES = new Set([401, 403, 408, 425, 429]);

const NAMESPACE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const GATEWAY_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;
const BEARER_PATTERN = /^bearer[ \t]+([\x21-\x7e]+)$/i;
const JSON_PATTERN = /^application\/json(?:\s*;\s*charset="?utf-8"?)?$/i;
const STATE_PATTERN = /^[A-Za-z]{1,64}$/;
const CONTROL_PATTERN = /\p{Cc}/u;

class TransportError extends Error {
  constructor(code, retryable, httpStatus) {
    super(`gateway transport failed: ${code}`);
    this.name = 'TransportError';
    this.code = code;
    this.retryable = retryable;
    if (httpStatus !== undefined) this.httpStatus = httpStatus;
  }
}

function ignore() {}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeIdentity(value) {
  return typeof value === 'string'
    && value.isWellFormed()
    && value !== ''
    && value === value.trim()
    && Buffer.byteLength(value) <= MAX_IDENTITY_BYTES
    && !CONTROL_PATTERN.test(value);
}

function isJsonContent(headers) {
  const encoding = headers['content-encoding'];
  return JSON_PATTERN.test(headers['content-type'] ?? '')
    && (encoding === undefined || encoding.toLowerCase() === 'identity');
}

function parseOrigin(origin, allowInsecureLoopback) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw new TypeError('origin is invalid');
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new TypeError('origin must contain only a scheme, host and port');
  }
  const insecureAllowed = allowInsecureLoopback && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !insecureAllowed) {
    throw new TypeError('origin must use https');
  }
  return url.origin;
}

function requireFilePath(name, value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    throw new TypeError(`${name} must be an absolute path`);
  }
}

function validateOptions(options) {
  const {
    origin, namespace, gateway, inboundTokenFile, outboundTokenFile, caFile,
    allowInsecureLoopback = false, timeoutMs = 5000,
  } = options ?? {};
  if (typeof allowInsecureLoopback !== 'boolean') {
    throw new TypeError('allowInsecureLoopback must be a boolean');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
  if (typeof namespace !== 'string' || !NAMESPACE_PATTERN.test(namespace)) {
    throw new TypeError('namespace is invalid');
  }
  if (typeof gateway !== 'string' || gateway.length > 253 || !GATEWAY_PATTERN.test(gateway)) {
    throw new TypeError('gateway is invalid');
  }
  requireFilePath('inboundTokenFile', inboundTokenFile);
  requireFilePath('outboundTokenFile', outboundTokenFile);
  if (inboundTokenFile === outboundTokenFile) {
    throw new TypeError('inboundTokenFile and outboundTokenFile must differ');
  }
  if (caFile !== undefined) requireFilePath('caFile', caFile);
  const eventsUrl = new URL(
    `/api/v1/gateways/${namespace}/${gateway}/events`,
    parseOrigin(origin, allowInsecureLoopback),
  );
  return { eventsUrl, inboundTokenFile, outboundTokenFile, caFile, timeoutMs };
}

async function readBoundedFile(path, limit) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0 || info.size > limit) throw new Error('unsupported file');
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new Error('file changed while reading');
    return buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
}

async function readToken(path) {
  try {
    const token = (await readBoundedFile(path, MAX_TOKEN_BYTES)).toString('latin1').trim();
    if (!TOKEN_PATTERN.test(token)) throw new Error('unsupported token');
    return token;
  } catch {
    throw new TransportError('credential_unavailable', true);
  }
}

async function readCertificateAuthority(path) {
  if (path === undefined) return undefined;
  try {
    const bundle = await readBoundedFile(path, MAX_CA_BYTES);
    if (!bundle.includes('-----BEGIN CERTIFICATE-----')) throw new Error('unsupported bundle');
    new X509Certificate(bundle);
    return bundle;
  } catch {
    throw new TransportError('ca_unavailable', true);
  }
}

async function withDeadline(timeoutMs, operation) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new TransportError('timeout', true));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

function exchange(url, { token, ca, body, signal }) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const client = secure ? https : http;
    const request = client.request(url, {
      method: 'POST',
      agent: new client.Agent({ keepAlive: false }),
      signal,
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        Authorization: `Bearer ${token}`,
        'Content-Length': body.length,
        'Content-Type': 'application/json',
      },
      ...(secure ? { ca, minVersion: 'TLSv1.2', rejectUnauthorized: true } : {}),
    });
    const fail = (error) => {
      reject(error);
      request.destroy();
    };
    request.on('error', () => fail(new TransportError('network', true)));
    request.on('response', (response) => {
      response.on('error', () => fail(new TransportError('network', true)));
      response.on('close', () => fail(new TransportError('network', true)));
      const status = response.statusCode;
      if (status !== 202) {
        fail(new TransportError('http_status', RETRYABLE_HTTP_STATUSES.has(status) || status >= 500, status));
        return;
      }
      if (!isJsonContent(response.headers)) {
        fail(new TransportError('invalid_response', true, status));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          fail(new TransportError('invalid_response', true, status));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (response.complete) resolve(Buffer.concat(chunks));
        else fail(new TransportError('network', true));
      });
    });
    request.end(body);
  });
}

function parseIngressResponse(body) {
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body));
  } catch {
    throw new TransportError('invalid_response', true, 202);
  }
  const valid = isRecord(value)
    && Object.keys(value).every((key) => INGRESS_FIELDS.has(key))
    && INGRESS_STATUSES.has(value.status)
    && isSafeIdentity(value.eventId)
    && typeof value.state === 'string'
    && STATE_PATTERN.test(value.state)
    && (value.message === undefined || typeof value.message === 'string');
  if (!valid) throw new TransportError('invalid_response', true, 202);
  return Object.freeze({ ...value });
}

function consumeBody(request, keepBytes, timeoutMs) {
  return new Promise((resolve) => {
    if (request.destroyed) {
      resolve({ state: 'aborted', oversized: false, body: null });
      return;
    }
    const chunks = [];
    let size = 0;
    let timer;
    const finish = (state) => {
      clearTimeout(timer);
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('close', onClose);
      request.pause();
      const oversized = size > keepBytes;
      const body = state === 'complete' && !oversized ? Buffer.concat(chunks) : null;
      resolve({ state, oversized, body });
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size <= keepBytes) chunks.push(chunk);
      else chunks.length = 0;
      if (size > MAX_DISCARD_BYTES) finish('overflow');
    };
    const onEnd = () => finish('complete');
    const onClose = () => finish('aborted');
    timer = setTimeout(() => finish('timeout'), timeoutMs);
    request.on('end', onEnd);
    request.on('close', onClose);
    request.on('data', onData);
  });
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function presentedToken(request) {
  const values = request.headersDistinct.authorization;
  if (values?.length !== 1) return null;
  return BEARER_PATTERN.exec(values[0])?.[1] ?? null;
}

function failure(status, error, headers = {}) {
  return { status, body: { error }, headers };
}

function success(body) {
  return { status: 200, body, headers: {} };
}

function wireReceipt(receipt) {
  if (isRecord(receipt)) {
    const { status, providerMessageId, message } = receipt;
    if (status === 'delivered' && isSafeIdentity(providerMessageId)) {
      return { status, providerMessageId };
    }
    if (DELIVERY_FAILURES.has(status)) {
      if (message === undefined) return { status };
      if (typeof message === 'string' && Buffer.byteLength(message) <= MAX_REASON_BYTES) {
        return { status, message };
      }
    }
  }
  throw new Error('invalid delivery receipt');
}

function writeOutcome(request, response, { status, body, headers }) {
  if (response.destroyed || response.headersSent) return;
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Length': payload.length,
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
    ...(request.complete ? {} : { Connection: 'close' }),
  });
  response.end(payload);
}

export function createTransport(options) {
  const { eventsUrl, inboundTokenFile, outboundTokenFile, caFile, timeoutMs } = validateOptions(options);

  async function postEvent(event) {
    let body;
    try {
      body = encodeEvent(event);
    } catch {
      throw new TransportError('invalid_event', false);
    }
    if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_REQUEST_BYTES) {
      throw new TransportError('invalid_event', false);
    }
    try {
      return await withDeadline(timeoutMs, async (signal) => {
        const [token, ca] = await Promise.all([
          readToken(inboundTokenFile),
          readCertificateAuthority(caFile),
        ]);
        signal.throwIfAborted();
        return parseIngressResponse(await exchange(eventsUrl, { token, ca, body, signal }));
      });
    } catch (error) {
      if (error instanceof TransportError) throw error;
      throw new TransportError('network', true);
    }
  }

  async function isAuthorized(request) {
    const presented = presentedToken(request);
    if (presented === null) return false;
    const expected = await withDeadline(timeoutMs, () => readToken(outboundTokenFile));
    return timingSafeEqual(digest(presented), digest(expected));
  }

  async function acceptDelivery(request, deliver) {
    if (!isJsonContent(request.headers)) return failure(415, 'unsupported media type');
    const { state, oversized, body } = await consumeBody(request, MAX_REQUEST_BYTES, timeoutMs);
    if (oversized) return failure(413, 'request too large');
    if (state === 'timeout') return failure(408, 'request timeout');
    if (state !== 'complete') return failure(400, 'invalid delivery');
    let delivery;
    try {
      delivery = parseDelivery(body);
    } catch {
      return failure(400, 'invalid delivery');
    }
    return success(wireReceipt(await deliver(delivery)));
  }

  async function dispatch(request, deliver) {
    if (!await isAuthorized(request)) {
      return failure(401, 'unauthorized', { 'WWW-Authenticate': 'Bearer' });
    }
    const method = ROUTES.get(request.url);
    if (method === undefined) return failure(404, 'not found');
    if (request.method !== method) return failure(405, 'method not allowed', { Allow: method });
    if (request.url === HEALTH_PATH) return success(health());
    if (request.url === CAPABILITIES_PATH) return success(capabilities());
    return acceptDelivery(request, deliver);
  }

  function handler(deliver) {
    if (typeof deliver !== 'function') throw new TypeError('deliver must be a function');
    return async (request, response) => {
      request.on('error', ignore);
      response.on('error', ignore);
      let outcome;
      try {
        outcome = await dispatch(request, deliver);
      } catch {
        outcome = failure(503, 'unavailable');
      }
      if (request.readableFlowing === null) await consumeBody(request, 0, timeoutMs);
      writeOutcome(request, response, outcome);
    };
  }

  return Object.freeze({ postEvent, handler });
}
