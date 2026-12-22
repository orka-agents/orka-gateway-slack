import { Buffer } from 'node:buffer';
import { TextDecoder } from 'node:util';

export const PROTOCOL_VERSION = 'orka.gateway.v1';

export const LIMITS = Object.freeze({
  bodyBytes: 256 * 1024,
  textBytes: 64 * 1024,
  interimTextBytes: 16 * 1024,
  identityBytes: 256,
  metadataEntries: 32,
  metadataKeyBytes: 256,
  metadataValueBytes: 256,
});

export const RECEIPT_REASONS = Object.freeze({
  invalid_delivery: 'delivery is invalid',
  unsupported_target: 'delivery target is unsupported',
  target_unavailable: 'delivery target is unavailable',
  permission_denied: 'provider denied the delivery',
  rate_limited: 'provider rate limit reached',
  provider_unavailable: 'provider is unavailable',
  provider_rejected: 'provider rejected the delivery',
  outcome_unknown: 'delivery outcome is unknown',
  event_closed: 'originating event is already closed',
  capacity_reached: 'adapter capacity reached',
});

const DEFAULT_RECEIPT_MESSAGES = Object.freeze({
  retryableError: 'temporary delivery failure',
  nonRetryableError: 'delivery failed permanently',
});

const ERROR_MESSAGES = Object.freeze({
  invalid_body: 'request body must be a byte buffer',
  body_required: 'request body is required',
  body_too_large: 'request body exceeds the size limit',
  invalid_unicode: 'value must be valid Unicode',
  invalid_json: 'request body must be exactly one valid JSON object',
  invalid_value: 'JSON values must be strings or supported objects',
  duplicate_field: 'object contains a duplicate field',
  unknown_field: 'object contains an unknown field',
  unexpected_field: 'field is not allowed here',
  missing_field: 'field is required',
  invalid_type: 'field has an invalid type',
  too_long: 'field exceeds the size limit',
  too_many_entries: 'field has too many entries',
  invalid_characters: 'field contains unsupported characters',
  invalid_key: 'field contains an invalid key',
  invalid_timestamp: 'field must be a valid RFC 3339 timestamp',
  invalid_time_order: 'field must not be before occurredAt',
  unsupported_version: 'protocol version is unsupported',
  unsupported_kind: 'delivery kind is unsupported',
  unsupported_event_type: 'event type is unsupported',
  unsupported_status: 'delivery status is unsupported',
});

const DELIVERY_FIELDS = new Set([
  'protocolVersion', 'deliveryId', 'idempotencyId', 'originatingEventId', 'taskRef', 'sessionRef',
  'kind', 'accountId', 'contextId', 'threadId', 'replyTarget', 'text', 'metadata',
]);
const REFERENCE_FIELDS = new Set(['namespace', 'name']);
const EVENT_FIELDS = new Set([
  'protocolVersion', 'externalEventId', 'eventType', 'accountId', 'contextId', 'threadId', 'sender',
  'text', 'replyTarget', 'occurredAt', 'receivedAt', 'metadata',
]);
const SENDER_FIELDS = new Set(['id', 'displayName']);

const TEXT_LIMIT_BY_KIND = new Map([
  ['final', LIMITS.textBytes],
  ['error', LIMITS.textBytes],
  ['message', LIMITS.interimTextBytes],
]);

const CONTROL = /\p{Cc}/u;
const CONTROL_EXCEPT_TEXT_WHITESPACE = /[^\P{Cc}\t\n\r]/u;
const METADATA_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const GRANT_REFERENCE_KEY = 'gatewayGrantRef';
const REPLY_GATE_KEY = 'orkaReplyGate';
const WHITE_SPACE = /[\p{White_Space}]/u;
const JSON_WHITE_SPACE = new Set([' ', '\t', '\n', '\r']);
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?(?:Z|([+-])([01]\d|2[0-3]):([0-5]\d))$/;
const CANONICAL_TIMESTAMP_LENGTH = 24;

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class ProtocolError extends Error {
  constructor(code, field) {
    super(field ? `${field}: ${ERROR_MESSAGES[code]}` : ERROR_MESSAGES[code]);
    this.name = 'ProtocolError';
    this.code = code;
    if (field) {
      this.field = field;
    }
  }
}

function fail(code, field) {
  throw new ProtocolError(code, field);
}

function parseObject(source) {
  let position = 0;

  const skipWhiteSpace = () => {
    while (JSON_WHITE_SPACE.has(source[position])) {
      position += 1;
    }
  };

  const readString = () => {
    const start = position;
    position += 1;
    while (position < source.length && source[position] !== '"') {
      position += source[position] === '\\' ? 2 : 1;
    }
    if (position >= source.length) {
      fail('invalid_json');
    }
    position += 1;
    let value;
    try {
      value = JSON.parse(source.slice(start, position));
    } catch {
      fail('invalid_json');
    }
    if (!value.isWellFormed()) {
      fail('invalid_unicode');
    }
    return value;
  };

  const readObject = (depth) => {
    const result = new Map();
    position += 1;
    skipWhiteSpace();
    if (source[position] === '}') {
      position += 1;
      return result;
    }
    for (;;) {
      skipWhiteSpace();
      if (source[position] !== '"') {
        fail('invalid_json');
      }
      const key = readString();
      if (result.has(key)) {
        fail('duplicate_field');
      }
      skipWhiteSpace();
      if (source[position] !== ':') {
        fail('invalid_json');
      }
      position += 1;
      skipWhiteSpace();
      if (source[position] === '"') {
        result.set(key, readString());
      } else if (source[position] === '{' && depth === 0) {
        result.set(key, readObject(depth + 1));
      } else {
        fail(position < source.length ? 'invalid_value' : 'invalid_json');
      }
      skipWhiteSpace();
      const delimiter = source[position];
      position += 1;
      if (delimiter === '}') {
        return result;
      }
      if (delimiter !== ',') {
        fail('invalid_json');
      }
    }
  };

  skipWhiteSpace();
  if (source[position] !== '{') {
    fail('invalid_json');
  }
  const result = readObject(0);
  skipWhiteSpace();
  if (position !== source.length) {
    fail('invalid_json');
  }
  return result;
}

function snapshotObject(value, field) {
  if (value === null || typeof value !== 'object') {
    fail('invalid_type', field);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail('invalid_type', field);
  }
  const result = new Map();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') {
      fail('unknown_field', field);
    }
    const entry = value[key];
    if (entry !== undefined) {
      result.set(key, entry);
    }
  }
  return result;
}

function requireKnownFields(fields, known, field) {
  for (const key of fields.keys()) {
    if (!known.has(key)) {
      fail('unknown_field', field);
    }
  }
}

function trimWhiteSpace(value) {
  let start = 0;
  let end = value.length;
  while (start < end && WHITE_SPACE.test(value[start])) {
    start += 1;
  }
  while (end > start && WHITE_SPACE.test(value[end - 1])) {
    end -= 1;
  }
  return value.slice(start, end);
}

function requireString(value, field) {
  if (typeof value !== 'string') {
    fail('invalid_type', field);
  }
  if (!value.isWellFormed()) {
    fail('invalid_unicode', field);
  }
  return value;
}

function boundedLine(value, limit, field) {
  const normalized = trimWhiteSpace(requireString(value, field));
  if (Buffer.byteLength(normalized, 'utf8') > limit) {
    fail('too_long', field);
  }
  if (CONTROL.test(normalized)) {
    fail('invalid_characters', field);
  }
  return normalized;
}

function optionalIdentity(value, field) {
  if (value === undefined) {
    return undefined;
  }
  return boundedLine(value, LIMITS.identityBytes, field) || undefined;
}

function requiredIdentity(value, field) {
  return optionalIdentity(value, field) ?? fail('missing_field', field);
}

function requiredText(value, limit) {
  if (value === undefined || value === '') {
    fail('missing_field', 'text');
  }
  const text = requireString(value, 'text');
  if (Buffer.byteLength(text, 'utf8') > limit) {
    fail('too_long', 'text');
  }
  if (CONTROL_EXCEPT_TEXT_WHITESPACE.test(text)) {
    fail('invalid_characters', 'text');
  }
  return text;
}

function frozenRecord(entries) {
  return Object.freeze(Object.fromEntries(entries.filter(([, value]) => value !== undefined)));
}

function normalizeMetadata(fields) {
  if (fields.size > LIMITS.metadataEntries) {
    fail('too_many_entries', 'metadata');
  }
  const normalized = new Map();
  for (const [rawKey, rawValue] of fields) {
    const key = trimWhiteSpace(rawKey);
    if (key.length > LIMITS.metadataKeyBytes || !METADATA_KEY.test(key)) {
      fail('invalid_key', 'metadata');
    }
    if (key === REPLY_GATE_KEY && rawKey !== key) {
      fail('invalid_key', 'metadata');
    }
    if (normalized.has(key)) {
      fail('duplicate_field', 'metadata');
    }
    const value = boundedLine(rawValue, LIMITS.metadataValueBytes, 'metadata');
    if (key === REPLY_GATE_KEY && rawValue !== value) {
      fail('invalid_characters', 'metadata');
    }
    normalized.set(key, value);
  }
  if (normalized.size === 0) {
    return undefined;
  }
  return frozenRecord([...normalized].sort(([left], [right]) => (left < right ? -1 : 1)));
}

function parsedObject(value, field) {
  if (value === undefined) {
    return undefined;
  }
  return value instanceof Map ? value : fail('invalid_type', field);
}

function normalizeReference(value, field) {
  const fields = parsedObject(value, field);
  if (fields === undefined) {
    return undefined;
  }
  requireKnownFields(fields, REFERENCE_FIELDS, field);
  return frozenRecord([
    ['namespace', requiredIdentity(fields.get('namespace'), `${field}.namespace`)],
    ['name', requiredIdentity(fields.get('name'), `${field}.name`)],
  ]);
}

export function normalizeTimestamp(value, field) {
  if (value === undefined) {
    return undefined;
  }
  let milliseconds;
  if (value instanceof Date) {
    milliseconds = value.getTime();
  } else {
    const match = TIMESTAMP.exec(requireString(value, field));
    if (match === null) {
      fail('invalid_timestamp', field);
    }
    const [, year, month, day, hour, minute, second, fraction = '', sign, offsetHour, offsetMinute] = match;
    const calendarDay = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (calendarDay.toISOString().slice(0, 10) !== `${year}-${month}-${day}`) {
      fail('invalid_timestamp', field);
    }
    const offsetMinutes = sign === undefined ? 0 : Number(offsetHour) * 60 + Number(offsetMinute);
    milliseconds = calendarDay.getTime()
      + ((Number(hour) * 60 + Number(minute)) * 60 + Number(second)) * 1000
      + Number(fraction.slice(0, 3).padEnd(3, '0'))
      - (sign === '-' ? -offsetMinutes : offsetMinutes) * 60_000;
  }
  if (!Number.isFinite(milliseconds)) {
    fail('invalid_timestamp', field);
  }
  const timestamp = new Date(milliseconds).toISOString();
  if (timestamp.length !== CANONICAL_TIMESTAMP_LENGTH) {
    fail('invalid_timestamp', field);
  }
  return timestamp;
}

export function parseDelivery(raw) {
  if (!(raw instanceof Uint8Array)) {
    fail('invalid_body');
  }
  if (raw.byteLength === 0) {
    fail('body_required');
  }
  if (raw.byteLength > LIMITS.bodyBytes) {
    fail('body_too_large');
  }
  let source;
  try {
    source = decoder.decode(raw);
  } catch {
    fail('invalid_unicode');
  }
  const fields = parseObject(source);
  requireKnownFields(fields, DELIVERY_FIELDS);
  if (fields.get('protocolVersion') !== PROTOCOL_VERSION) {
    fail('unsupported_version', 'protocolVersion');
  }
  const kind = fields.get('kind');
  const textLimit = TEXT_LIMIT_BY_KIND.get(kind) ?? fail('unsupported_kind', 'kind');
  const metadata = parsedObject(fields.get('metadata'), 'metadata');
  return frozenRecord([
    ['protocolVersion', PROTOCOL_VERSION],
    ['deliveryId', requiredIdentity(fields.get('deliveryId'), 'deliveryId')],
    ['idempotencyId', requiredIdentity(fields.get('idempotencyId'), 'idempotencyId')],
    ['originatingEventId', requiredIdentity(fields.get('originatingEventId'), 'originatingEventId')],
    ['taskRef', normalizeReference(fields.get('taskRef'), 'taskRef')],
    ['sessionRef', normalizeReference(fields.get('sessionRef'), 'sessionRef')],
    ['kind', kind],
    ['accountId', requiredIdentity(fields.get('accountId'), 'accountId')],
    ['contextId', requiredIdentity(fields.get('contextId'), 'contextId')],
    ['threadId', optionalIdentity(fields.get('threadId'), 'threadId')],
    ['replyTarget', requiredIdentity(fields.get('replyTarget'), 'replyTarget')],
    ['text', requiredText(fields.get('text'), textLimit)],
    ['metadata', metadata === undefined ? undefined : normalizeMetadata(metadata)],
  ]);
}

export function encodeEvent(event) {
  const fields = snapshotObject(event, 'event');
  requireKnownFields(fields, EVENT_FIELDS, 'event');
  if (fields.has('protocolVersion') && fields.get('protocolVersion') !== PROTOCOL_VERSION) {
    fail('unsupported_version', 'protocolVersion');
  }
  if (fields.has('eventType') && fields.get('eventType') !== 'text') {
    fail('unsupported_event_type', 'eventType');
  }
  if (!fields.has('sender')) {
    fail('missing_field', 'sender');
  }
  const sender = snapshotObject(fields.get('sender'), 'sender');
  requireKnownFields(sender, SENDER_FIELDS, 'sender');
  const occurredAt = normalizeTimestamp(fields.get('occurredAt'), 'occurredAt');
  const receivedAt = normalizeTimestamp(fields.get('receivedAt'), 'receivedAt');
  if (occurredAt !== undefined && receivedAt !== undefined && receivedAt < occurredAt) {
    fail('invalid_time_order', 'receivedAt');
  }
  const metadata = fields.has('metadata')
    ? normalizeMetadata(snapshotObject(fields.get('metadata'), 'metadata'))
    : undefined;
  if (metadata !== undefined && Object.hasOwn(metadata, GRANT_REFERENCE_KEY)) {
    fail('invalid_key', 'metadata');
  }
  return Buffer.from(JSON.stringify(frozenRecord([
    ['protocolVersion', PROTOCOL_VERSION],
    ['externalEventId', requiredIdentity(fields.get('externalEventId'), 'externalEventId')],
    ['eventType', 'text'],
    ['accountId', requiredIdentity(fields.get('accountId'), 'accountId')],
    ['contextId', requiredIdentity(fields.get('contextId'), 'contextId')],
    ['threadId', optionalIdentity(fields.get('threadId'), 'threadId')],
    ['sender', frozenRecord([
      ['id', requiredIdentity(sender.get('id'), 'sender.id')],
      ['displayName', optionalIdentity(sender.get('displayName'), 'sender.displayName')],
    ])],
    ['text', requiredText(fields.get('text'), LIMITS.textBytes)],
    ['replyTarget', optionalIdentity(fields.get('replyTarget'), 'replyTarget')],
    ['occurredAt', occurredAt],
    ['receivedAt', receivedAt],
    ['metadata', metadata],
  ])), 'utf8');
}

export function health() {
  return Object.freeze({ status: 'ok' });
}

export function capabilities() {
  return Object.freeze({
    protocolVersion: PROTOCOL_VERSION,
    adapterName: 'orka-chat-adapter',
    adapterVersion: 'v1',
    capabilities: Object.freeze({
      inboundText: true,
      outboundText: true,
      threads: true,
      senderIdentity: true,
      explicitSessions: false,
      idempotentDelivery: true,
      interimDelivery: true,
      verifiedAudience: true,
    }),
  });
}

export function receipt(status, providerMessageId, reason) {
  const messageId = providerMessageId ?? undefined;
  if (status === 'delivered') {
    if (reason !== undefined && reason !== null) {
      fail('unexpected_field', 'reason');
    }
    return frozenRecord([
      ['status', status],
      ['providerMessageId', optionalIdentity(messageId, 'providerMessageId')],
    ]);
  }
  if (typeof status !== 'string' || !Object.hasOwn(DEFAULT_RECEIPT_MESSAGES, status)) {
    fail('unsupported_status', 'status');
  }
  if (messageId !== undefined) {
    fail('unexpected_field', 'providerMessageId');
  }
  const message = typeof reason === 'string' && Object.hasOwn(RECEIPT_REASONS, reason)
    ? RECEIPT_REASONS[reason]
    : DEFAULT_RECEIPT_MESSAGES[status];
  return Object.freeze({ status, message });
}
