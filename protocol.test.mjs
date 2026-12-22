import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { inspect } from 'node:util';

import {
  LIMITS,
  PROTOCOL_VERSION,
  ProtocolError,
  RECEIPT_REASONS,
  capabilities,
  encodeEvent,
  health,
  parseDelivery,
  receipt,
} from './protocol.mjs';

const delivery = (overrides = {}) => ({
  protocolVersion: 'orka.gateway.v1',
  deliveryId: 'delivery-1',
  idempotencyId: 'operation-1',
  originatingEventId: 'event-1',
  kind: 'final',
  accountId: 'account-1',
  contextId: 'context-1',
  replyTarget: 'reply-1',
  text: 'hello',
  ...overrides,
});

const event = (overrides = {}) => ({
  protocolVersion: 'orka.gateway.v1',
  externalEventId: 'event-1',
  eventType: 'text',
  accountId: 'account-1',
  contextId: 'context-1',
  sender: { id: 'sender-1' },
  text: 'hello',
  ...overrides,
});

const bytes = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
const parse = (overrides) => parseDelivery(bytes(delivery(overrides)));
const encode = (overrides) => JSON.parse(encodeEvent(event(overrides)).toString('utf8'));

const rejects = (action, code, field) => {
  assert.throws(action, (error) => {
    assert.ok(error instanceof ProtocolError);
    assert.equal(error.code, code);
    assert.equal(error.field, field);
    assert.equal(error.cause, undefined);
    return true;
  });
};

const metadataEntries = (count) => Object.fromEntries(
  Array.from({ length: count }, (_, index) => [`key-${index}`, 'value']),
);

test('parseDelivery returns a deeply frozen normalized request', () => {
  const parsed = parse({
    deliveryId: ' delivery-1\u0085',
    threadId: ' thread-1 ',
    taskRef: { namespace: 'default', name: 'task-1' },
    sessionRef: { namespace: 'default', name: 'session-1' },
    text: ' line one\r\n\tline two ',
    metadata: { ' eventId ': ' event-1 ' },
  });
  assert.deepEqual(parsed, delivery({
    threadId: 'thread-1',
    taskRef: { namespace: 'default', name: 'task-1' },
    sessionRef: { namespace: 'default', name: 'session-1' },
    text: ' line one\r\n\tline two ',
    metadata: { eventId: 'event-1' },
  }));
  for (const value of [parsed, parsed.taskRef, parsed.sessionRef, parsed.metadata]) {
    assert.ok(Object.isFrozen(value));
  }
});

test('parseDelivery omits empty optional fields and accepts surrounding JSON white space', () => {
  const parsed = parseDelivery(bytes(` \n${JSON.stringify(delivery({ threadId: '', metadata: {} }), null, 2)}\t `));
  assert.deepEqual(parsed, delivery());
});

test('parseDelivery accepts every kind up to its text byte limit', () => {
  for (const [kind, limit] of [
    ['final', LIMITS.textBytes],
    ['error', LIMITS.textBytes],
    ['message', LIMITS.interimTextBytes],
  ]) {
    const text = 'é'.repeat(limit / 2);
    assert.equal(parse({ kind, text }).text, text);
    rejects(() => parse({ kind, text: `${text}x` }), 'too_long', 'text');
  }
});

test('parseDelivery bounds the raw body before decoding it', () => {
  const body = JSON.stringify(delivery());
  assert.equal(parseDelivery(bytes(body.padEnd(LIMITS.bodyBytes))).deliveryId, 'delivery-1');
  rejects(() => parseDelivery(bytes(body.padEnd(LIMITS.bodyBytes + 1))), 'body_too_large');
  rejects(() => parseDelivery(Buffer.alloc(0)), 'body_required');
  rejects(() => parseDelivery(body), 'invalid_body');
  rejects(() => parseDelivery(undefined), 'invalid_body');
});

test('parseDelivery rejects malformed JSON', () => {
  const body = JSON.stringify(delivery());
  for (const source of [
    'nope', '[]', '"text"', 'null', '{', '{"kind"', '{"kind":', '{"kind":"final"', '{"kind":"final",}',
    '{"kind" "final"}', '{kind:"final"}', '{"kind":"\\x"}', '{"kind":"a\nb"}', '{"kind":"\\',
    `${body}{}`, `${body}x`, `﻿${body}`,
  ]) {
    rejects(() => parseDelivery(bytes(source)), 'invalid_json');
  }
});

test('parseDelivery rejects unsupported JSON values and nesting', () => {
  for (const value of ['null', 'true', '1', '[]', '{"nested":{}}', '{"nested":null}']) {
    rejects(() => parseDelivery(bytes(`{"metadata":${value}}`)), 'invalid_value');
  }
  rejects(() => parseDelivery(bytes(`${'{"a":'.repeat(20_000)}""${'}'.repeat(20_000)}`)), 'invalid_value');
});

test('parseDelivery rejects duplicate keys at every level', () => {
  const body = JSON.stringify(delivery()).slice(0, -1);
  for (const suffix of [
    ',"text":"again"}',
    ',"\\u0074ext":"again"}',
    ',"taskRef":{"namespace":"a","name":"b","name":"c"}}',
    ',"metadata":{"trace":"a","trace":"b"}}',
  ]) {
    rejects(() => parseDelivery(bytes(`${body}${suffix}`)), 'duplicate_field');
  }
  rejects(() => parse({ metadata: { trace: 'a', ' trace ': 'b' } }), 'duplicate_field', 'metadata');
});

test('parseDelivery rejects unknown and case-folded fields', () => {
  rejects(() => parse({ rawPayload: 'x' }), 'unknown_field');
  rejects(() => parse({ DeliveryId: 'x' }), 'unknown_field');
  rejects(() => parseDelivery(bytes(`${JSON.stringify(delivery()).slice(0, -1)},"__proto__":{}}`)), 'unknown_field');
  rejects(() => parse({ taskRef: { namespace: 'a', name: 'b', uid: 'c' } }), 'unknown_field', 'taskRef');
});

test('parseDelivery rejects invalid Unicode instead of replacing it', () => {
  const [before, after] = JSON.stringify(delivery({ text: '@' })).split('@');
  rejects(() => parseDelivery(Buffer.concat([bytes(before), Buffer.from([0xff]), bytes(after)])), 'invalid_unicode');
  for (const escape of ['\\ud800', '\\udc00', '\\ud800\\ud800', '\\ud800x', '\\ud800\\u0041']) {
    rejects(() => parseDelivery(bytes(`${before}${escape}${after}`)), 'invalid_unicode');
  }
  assert.equal(parseDelivery(bytes(`${before}\\ud83c\\udf0d${after}`)).text, '🌍');
  assert.equal(parseDelivery(bytes(`${before}\\\\ud800${after}`)).text, '\\ud800');
});

test('parseDelivery requires and bounds identities', () => {
  for (const field of ['deliveryId', 'idempotencyId', 'originatingEventId', 'accountId', 'contextId', 'replyTarget']) {
    rejects(() => parse({ [field]: undefined }), 'missing_field', field);
    rejects(() => parse({ [field]: ' \t ' }), 'missing_field', field);
    rejects(() => parse({ [field]: {} }), 'invalid_type', field);
    rejects(() => parse({ [field]: 'a\u0000b' }), 'invalid_characters', field);
    rejects(() => parse({ [field]: 'a\u0085b' }), 'invalid_characters', field);
    assert.equal(parse({ [field]: 'é'.repeat(128) })[field], 'é'.repeat(128));
    rejects(() => parse({ [field]: `${'é'.repeat(128)}x` }), 'too_long', field);
  }
  rejects(() => parse({ threadId: 'x'.repeat(257) }), 'too_long', 'threadId');
});

test('parseDelivery validates the version, kind, text, and references', () => {
  rejects(() => parse({ protocolVersion: undefined }), 'unsupported_version', 'protocolVersion');
  rejects(() => parse({ protocolVersion: 'orka.gateway.v2' }), 'unsupported_version', 'protocolVersion');
  rejects(() => parse({ kind: undefined }), 'unsupported_kind', 'kind');
  rejects(() => parse({ kind: 'progress' }), 'unsupported_kind', 'kind');
  rejects(() => parse({ text: undefined }), 'missing_field', 'text');
  rejects(() => parse({ text: '' }), 'missing_field', 'text');
  rejects(() => parse({ text: {} }), 'invalid_type', 'text');
  rejects(() => parse({ text: 'work\u0000ing' }), 'invalid_characters', 'text');
  rejects(() => parse({ text: 'work\u007fing' }), 'invalid_characters', 'text');
  rejects(() => parse({ taskRef: 'task-1' }), 'invalid_type', 'taskRef');
  rejects(() => parse({ sessionRef: { namespace: 'default' } }), 'missing_field', 'sessionRef.name');
});

test('parseDelivery bounds metadata', () => {
  assert.equal(Object.keys(parse({ metadata: metadataEntries(32) }).metadata).length, 32);
  rejects(() => parse({ metadata: metadataEntries(33) }), 'too_many_entries', 'metadata');
  rejects(() => parse({ metadata: 'trace' }), 'invalid_type', 'metadata');
  assert.deepEqual(parse({ metadata: { ['k'.repeat(256)]: 'v'.repeat(256) } }).metadata, {
    ['k'.repeat(256)]: 'v'.repeat(256),
  });
  for (const key of ['', ' ', '-trace', 'bad key', 'clé', 'k'.repeat(257)]) {
    rejects(() => parse({ metadata: { [key]: 'value' } }), 'invalid_key', 'metadata');
  }
  rejects(() => parse({ metadata: { trace: 'v'.repeat(257) } }), 'too_long', 'metadata');
  rejects(() => parse({ metadata: { trace: 'a\nb' } }), 'invalid_characters', 'metadata');
});

test('metadata accepts only exact spellings of the reply gate', () => {
  const exact = { orkaReplyGate: 'checked-v1' };
  for (const action of [parse, encode]) {
    assert.deepEqual(action({ metadata: exact }).metadata, exact);
    assert.deepEqual(action({ metadata: { orkaReplyGate: 'unchecked' } }).metadata, { orkaReplyGate: 'unchecked' });
    for (const space of [' ', '\t', '\r\n', '\u0085', ' ', ' ', '　']) {
      for (const pad of [(value) => `${space}${value}`, (value) => `${value}${space}`]) {
        const key = pad('orkaReplyGate');
        const value = pad('checked-v1');
        rejects(() => action({ metadata: { [key]: 'checked-v1' } }), 'invalid_key', 'metadata');
        rejects(() => action({ metadata: { [key]: value } }), 'invalid_key', 'metadata');
        rejects(() => action({ metadata: { orkaReplyGate: value } }), 'invalid_characters', 'metadata');
      }
    }
    rejects(() => action({ metadata: { orkaReplyGate: ' ' } }), 'invalid_characters', 'metadata');
    rejects(() => action({ metadata: { ...exact, ' orkaReplyGate': 'checked-v1' } }), 'invalid_key', 'metadata');
    rejects(() => action({ metadata: { ' orkaReplyGate': 'checked-v1', ...exact } }), 'invalid_key', 'metadata');
  }
});

test('metadata still normalizes other entries beside the reply gate', () => {
  for (const action of [parse, encode]) {
    assert.deepEqual(action({
      metadata: { ' trace ': ' checked-v1 ', orkaReplyGate: 'checked-v1', ' note': '' },
    }).metadata, { note: '', orkaReplyGate: 'checked-v1', trace: 'checked-v1' });
    rejects(() => action({
      metadata: { orkaReplyGate: 'checked-v1', trace: 'a', ' trace ': 'b' },
    }), 'duplicate_field', 'metadata');
  }
  rejects(() => encode({ metadata: { orkaReplyGate: 1 } }), 'invalid_type', 'metadata');
  rejects(() => parse({ metadata: { orkaReplyGate: 'v'.repeat(257) } }), 'too_long', 'metadata');
});

test('encodeEvent emits deterministic normalized JSON', () => {
  const encoded = encodeEvent({
    metadata: { zeta: ' 2 ', alpha: '1' },
    receivedAt: new Date('2026-07-16T07:00:01.000Z'),
    occurredAt: '2026-07-16T09:00:00.1234567+02:00',
    replyTarget: ' reply-1 ',
    text: ' hello\n',
    sender: { displayName: ' Sample Person ', id: 'sender-1' },
    threadId: 'thread-1',
    contextId: 'context-1',
    accountId: 'account-1',
    externalEventId: ' event-1 ',
  });
  assert.ok(Buffer.isBuffer(encoded));
  assert.equal(encoded.toString('utf8'), '{"protocolVersion":"orka.gateway.v1","externalEventId":"event-1",'
    + '"eventType":"text","accountId":"account-1","contextId":"context-1","threadId":"thread-1",'
    + '"sender":{"id":"sender-1","displayName":"Sample Person"},"text":" hello\\n","replyTarget":"reply-1",'
    + '"occurredAt":"2026-07-16T07:00:00.123Z","receivedAt":"2026-07-16T07:00:01.000Z",'
    + '"metadata":{"alpha":"1","zeta":"2"}}');
});

test('encodeEvent omits absent optional fields without changing its input', () => {
  const input = Object.freeze(event({ threadId: undefined, replyTarget: '', metadata: {} }));
  assert.deepEqual(JSON.parse(encodeEvent(input).toString('utf8')), event());
});

test('encodeEvent keeps the largest escaped event within the body limit', () => {
  const quoted = '"'.repeat(256);
  const metadata = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [
    `${index}`.padStart(256, 'k'), quoted,
  ]));
  const encoded = encodeEvent({
    externalEventId: quoted, accountId: quoted, contextId: quoted, threadId: quoted, replyTarget: quoted,
    sender: { id: quoted, displayName: quoted }, text: '"'.repeat(LIMITS.textBytes), metadata,
  });
  assert.ok(encoded.byteLength <= LIMITS.bodyBytes);
});

test('encodeEvent rejects unknown, missing, and invalid fields', () => {
  rejects(() => encodeEvent(null), 'invalid_type', 'event');
  rejects(() => encodeEvent([]), 'invalid_type', 'event');
  rejects(() => encodeEvent(new Map()), 'invalid_type', 'event');
  rejects(() => encode({ rawPayload: {} }), 'unknown_field', 'event');
  rejects(() => encode({ [Symbol('raw')]: 'x' }), 'unknown_field', 'event');
  rejects(() => encode({ sender: { id: 'sender-1', email: 'x' } }), 'unknown_field', 'sender');
  rejects(() => encode({ sender: undefined }), 'missing_field', 'sender');
  rejects(() => encode({ sender: {} }), 'missing_field', 'sender.id');
  rejects(() => encode({ sender: 'sender-1' }), 'invalid_type', 'sender');
  for (const field of ['externalEventId', 'accountId', 'contextId']) {
    rejects(() => encode({ [field]: undefined }), 'missing_field', field);
    rejects(() => encode({ [field]: 7 }), 'invalid_type', field);
    rejects(() => encode({ [field]: null }), 'invalid_type', field);
  }
  rejects(() => encode({ protocolVersion: 'orka.gateway.v2' }), 'unsupported_version', 'protocolVersion');
  rejects(() => encode({ protocolVersion: null }), 'unsupported_version', 'protocolVersion');
  rejects(() => encode({ eventType: 'image' }), 'unsupported_event_type', 'eventType');
  rejects(() => encode({ replyTarget: 'x'.repeat(257) }), 'too_long', 'replyTarget');
});

test('encodeEvent bounds text and refuses lone surrogates', () => {
  assert.equal(encode({ text: 'é'.repeat(LIMITS.textBytes / 2) }).text.length, LIMITS.textBytes / 2);
  rejects(() => encode({ text: 'x'.repeat(LIMITS.textBytes + 1) }), 'too_long', 'text');
  rejects(() => encode({ text: '' }), 'missing_field', 'text');
  rejects(() => encode({ text: 'a\u001bb' }), 'invalid_characters', 'text');
  rejects(() => encode({ text: 'a\ud800' }), 'invalid_unicode', 'text');
});

test('encodeEvent refuses delegated authority', () => {
  rejects(() => encode({ eventType: 'delegatedText' }), 'unsupported_event_type', 'eventType');
  rejects(() => encode({ metadata: { ' gatewayGrantRef ': 'grant-1' } }), 'invalid_key', 'metadata');
});

test('encodeEvent bounds and normalizes metadata', () => {
  rejects(() => encode({ metadata: metadataEntries(33) }), 'too_many_entries', 'metadata');
  rejects(() => encode({ metadata: { trace: 'a', ' trace ': 'b' } }), 'duplicate_field', 'metadata');
  rejects(() => encode({ metadata: { trace: 1 } }), 'invalid_type', 'metadata');
  rejects(() => encode({ metadata: ['trace'] }), 'invalid_type', 'metadata');
});

test('encodeEvent validates timestamps and their order', () => {
  assert.equal(encode({ occurredAt: '2024-02-29T23:59:59Z' }).occurredAt, '2024-02-29T23:59:59.000Z');
  assert.equal(encode({ occurredAt: '2026-01-01T00:30:00-01:30' }).occurredAt, '2026-01-01T02:00:00.000Z');
  for (const value of [
    '', '2026-02-29T00:00:00Z', '2026-13-01T00:00:00Z', '2026-01-01T24:00:00Z', '2026-01-01T00:00:60Z',
    '2026-01-01', '2026-01-01T00:00:00', '2026-01-01T00:00:00+0100', '1784185200', '9999-12-31T23:59:59-01:00',
    new Date(Number.NaN),
  ]) {
    rejects(() => encode({ occurredAt: value }), 'invalid_timestamp', 'occurredAt');
  }
  rejects(() => encode({ occurredAt: 1_784_185_200 }), 'invalid_type', 'occurredAt');
  rejects(() => encode({
    occurredAt: '2026-01-01T00:00:01Z', receivedAt: '2026-01-01T00:00:00Z',
  }), 'invalid_time_order', 'receivedAt');
});

test('health and capabilities match the strict v1 response shapes', () => {
  assert.deepEqual(health(), { status: 'ok' });
  assert.deepEqual(capabilities(), {
    protocolVersion: PROTOCOL_VERSION,
    adapterName: 'orka-chat-adapter',
    adapterVersion: 'v1',
    capabilities: {
      inboundText: true,
      outboundText: true,
      threads: true,
      senderIdentity: true,
      explicitSessions: false,
      idempotentDelivery: true,
      interimDelivery: true,
      verifiedAudience: true,
    },
  });
  for (const value of [health(), capabilities(), capabilities().capabilities]) {
    assert.ok(Object.isFrozen(value));
  }
});

test('receipt builds each valid delivery response', () => {
  const delivered = receipt('delivered', ' message-1 ');
  assert.deepEqual(delivered, { status: 'delivered', providerMessageId: 'message-1' });
  assert.ok(Object.isFrozen(delivered));
  assert.deepEqual(receipt('delivered'), { status: 'delivered' });
  for (const status of ['retryableError', 'nonRetryableError']) {
    for (const [reason, message] of Object.entries(RECEIPT_REASONS)) {
      assert.deepEqual(receipt(status, undefined, reason), { status, message });
    }
    assert.ok(Object.isFrozen(receipt(status)));
  }
});

test('receipt never forwards arbitrary reason text', () => {
  for (const reason of [undefined, null, 'private-canary', 'constructor', new Error('private-canary')]) {
    assert.deepEqual(receipt('retryableError', null, reason), {
      status: 'retryableError', message: 'temporary delivery failure',
    });
    assert.deepEqual(receipt('nonRetryableError', null, reason), {
      status: 'nonRetryableError', message: 'delivery failed permanently',
    });
  }
});

test('receipt rejects invalid combinations', () => {
  for (const status of ['sent', 'constructor', '', undefined, ['retryableError']]) {
    rejects(() => receipt(status), 'unsupported_status', 'status');
  }
  rejects(() => receipt('delivered', 'x'.repeat(257)), 'too_long', 'providerMessageId');
  rejects(() => receipt('delivered', 'a\nb'), 'invalid_characters', 'providerMessageId');
  rejects(() => receipt('delivered', 7), 'invalid_type', 'providerMessageId');
  rejects(() => receipt('delivered', 'message-1', 'rate_limited'), 'unexpected_field', 'reason');
  rejects(() => receipt('retryableError', 'message-1'), 'unexpected_field', 'providerMessageId');
});

test('errors never contain input keys or values', () => {
  const canary = 'private-canary';
  const actions = [
    () => parseDelivery(bytes(canary)),
    () => parseDelivery(bytes(`{"kind":"${canary}\\x"}`)),
    () => parse({ [canary]: canary }),
    () => parse({ protocolVersion: canary }),
    () => parse({ kind: canary }),
    () => parse({ replyTarget: `${canary}\u0000` }),
    () => parse({ text: `${canary}\u0000` }),
    () => parse({ metadata: { [`${canary} key`]: canary } }),
    () => parse({ metadata: { trace: `${canary}\u0000` } }),
    () => encode({ [canary]: canary }),
    () => encode({ sender: { id: canary, [canary]: canary } }),
    () => encode({ occurredAt: canary }),
    () => receipt(canary),
    () => receipt('delivered', `${canary}\u0000`),
  ];
  for (const action of actions) {
    assert.throws(action, (error) => {
      assert.ok(error instanceof ProtocolError);
      assert.ok(!inspect(error, { showHidden: true }).includes(canary));
      return true;
    });
  }
});
