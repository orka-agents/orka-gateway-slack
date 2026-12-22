import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { Ledger, RETENTION_MS, ROUTE_TTL_MS } from './ledger.mjs';

const START = Date.parse('2026-12-01T12:00:00.000Z');

function makeEvent(overrides = {}) {
  return {
    protocolVersion: 'orka.gateway.v1',
    externalEventId: 'external-1',
    eventType: 'text',
    accountId: 'account-1',
    contextId: 'context-1',
    threadId: 'thread-1',
    sender: { id: 'sender-1', displayName: 'Synthetic Display Name' },
    text: 'synthetic inbound question',
    replyTarget: 'reply-1',
    occurredAt: new Date(START).toISOString(),
    ...overrides,
  };
}

function makeDelivery(overrides = {}) {
  return {
    protocolVersion: 'orka.gateway.v1',
    deliveryId: 'delivery-1',
    idempotencyId: 'idempotency-1',
    originatingEventId: 'event-1',
    kind: 'final',
    accountId: 'account-1',
    contextId: 'context-1',
    threadId: 'thread-1',
    replyTarget: 'reply-1',
    text: 'synthetic outbound answer',
    ...overrides,
  };
}

function code(expected) {
  return (error) => error.name === 'LedgerError' && error.code === expected;
}

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'chat-ledger-'));
  const filename = join(directory, 'ledger.sqlite');
  const clock = { now: START };
  const ledgers = [];
  const open = () => {
    const ledger = new Ledger(filename, { now: () => clock.now, ...options });
    ledgers.push(ledger);
    return ledger;
  };
  t.after(() => {
    ledgers.forEach((ledger) => ledger.close());
    rmSync(directory, { recursive: true, force: true });
  });
  return { clock, directory, filename, open };
}

test('remember stores the route without text or display name', (t) => {
  const { filename, open } = fixture(t);
  const ledger = open();
  const event = makeEvent({
    metadata: { zone: 'b', area: 'a' },
    receivedAt: new Date(START + 1000).toISOString(),
  });
  assert.equal(ledger.remember(event, 'event-1'), undefined);
  const { text, ...expected } = event;
  expected.sender = { id: 'sender-1' };
  const route = ledger.route(makeDelivery());
  assert.deepEqual(route, expected);
  assert.ok(Object.isFrozen(route) && Object.isFrozen(route.sender) && Object.isFrozen(route.metadata));

  const delivery = makeDelivery();
  ledger.claim(delivery);
  ledger.complete(delivery, 'provider-1');
  ledger.close();
  const bytes = readFileSync(filename);
  for (const secret of [text, event.sender.displayName, delivery.text]) {
    assert.equal(bytes.includes(secret), false);
  }
  assert.equal(statSync(filename).mode & 0o077, 0);
});

test('identical replay is accepted across restart and divergent replay is rejected', (t) => {
  const { open } = fixture(t);
  const first = open();
  first.remember(makeEvent(), 'event-1');
  first.close();
  const ledger = open();
  ledger.remember(makeEvent(), 'event-1');
  ledger.remember(makeEvent({ receivedAt: new Date(START + 5000).toISOString() }), 'event-1');

  const divergent = [
    [makeEvent(), 'event-2'],
    [makeEvent({ externalEventId: 'external-2' }), 'event-1'],
    [makeEvent({ accountId: 'account-2' }), 'event-1'],
    [makeEvent({ contextId: 'context-2' }), 'event-1'],
    [makeEvent({ threadId: 'thread-2' }), 'event-1'],
    [makeEvent({ replyTarget: 'reply-2' }), 'event-1'],
    [makeEvent({ sender: { id: 'sender-2' } }), 'event-1'],
    [makeEvent({ occurredAt: new Date(START - 1).toISOString() }), 'event-1'],
    [makeEvent({ metadata: { area: 'a' } }), 'event-1'],
  ];
  for (const [event, eventId] of divergent) {
    assert.throws(() => ledger.remember(event, eventId), code('route_conflict'));
  }
  assert.equal(ledger.route(makeDelivery()).threadId, 'thread-1');
});

test('an event joining two recorded routes is rejected', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  ledger.remember(makeEvent(), 'event-1');
  ledger.remember(makeEvent({ externalEventId: 'external-2' }), 'event-2');
  assert.throws(() => ledger.remember(makeEvent(), 'event-2'), code('route_conflict'));
});

test('remember rejects malformed events', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  const malformed = [
    null,
    makeEvent({ protocolVersion: 'orka.gateway.v2' }),
    makeEvent({ eventType: 'delegatedText' }),
    makeEvent({ threadId: undefined }),
    makeEvent({ replyTarget: '' }),
    makeEvent({ accountId: ' account-1' }),
    makeEvent({ contextId: 'x'.repeat(257) }),
    makeEvent({ externalEventId: 'line\nbreak' }),
    makeEvent({ sender: { id: 'sender-1', email: 'unexpected' } }),
    makeEvent({ occurredAt: undefined }),
    makeEvent({ occurredAt: 'yesterday' }),
    makeEvent({ metadata: { area: 1 } }),
    makeEvent({ raw: {} }),
  ];
  for (const event of malformed) {
    assert.throws(() => ledger.remember(event, 'event-1'), code('event_invalid'));
  }
  assert.throws(() => ledger.remember(makeEvent(), ''), code('event_invalid'));
});

test('remember rejects impossible calendar dates, times and offsets', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  const impossible = [
    '2027-02-29T12:00:00Z',
    '2027-02-30T12:00:00Z',
    '2027-04-31T12:00:00Z',
    '2100-02-29T12:00:00Z',
    '2027-00-10T12:00:00Z',
    '2027-13-01T12:00:00Z',
    '2027-01-00T12:00:00Z',
    '2027-01-32T12:00:00Z',
    '2027-01-01T24:00:00Z',
    '2027-01-01T12:60:00Z',
    '2027-01-01T12:00:60Z',
    '2027-01-01T12:00:00+24:00',
    '2027-01-01T12:00:00-00:60',
    '9999-12-31T23:59:59-00:01',
  ];
  for (const value of impossible) {
    for (const field of ['occurredAt', 'receivedAt']) {
      const event = makeEvent({ [field]: value });
      assert.throws(() => ledger.remember(event, 'event-1'), code('event_invalid'), `${field} ${value}`);
    }
  }
  assert.equal(ledger.route(makeDelivery()), null);
});

test('leap days and equivalent offsets identify the same instant', (t) => {
  const { clock, open } = fixture(t);
  const ledger = open();
  clock.now = Date.parse('2028-02-29T12:00:00.000Z');
  const equivalent = [
    '2028-02-29T12:00:00.123Z',
    '2028-02-29T12:00:00.123456789Z',
    '2028-03-01T01:30:00.123+13:30',
    '2028-02-29T00:30:00.123-11:30',
  ];
  for (const occurredAt of equivalent) {
    ledger.remember(makeEvent({ occurredAt, receivedAt: occurredAt }), 'event-1');
  }
  assert.equal(ledger.route(makeDelivery()).occurredAt, equivalent[0]);
  assert.throws(
    () => ledger.remember(makeEvent({ occurredAt: '2028-02-29T12:00:00.124Z' }), 'event-1'),
    code('route_conflict'),
  );
});

test('route and claim require every routing identity to match', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  ledger.remember(makeEvent(), 'event-1');
  for (const field of ['originatingEventId', 'accountId', 'contextId', 'threadId', 'replyTarget']) {
    const mismatch = makeDelivery({ [field]: 'elsewhere' });
    assert.equal(ledger.route(mismatch), null);
    assert.throws(() => ledger.claim(mismatch), code('route_unknown'));
    const missing = makeDelivery({ [field]: undefined });
    assert.equal(ledger.route(missing), null);
    assert.throws(() => ledger.claim(missing), code('delivery_invalid'));
  }
  assert.equal(ledger.route(null), null);
  assert.deepEqual(ledger.claim(makeDelivery()), { state: 'claimed' });
});

test('claim enforces protocol, kind and text bounds', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  ledger.remember(makeEvent(), 'event-1');
  const malformed = [
    { protocolVersion: undefined },
    { kind: 'broadcast' },
    { text: '' },
    { text: 'bad\u0000text' },
    { text: '\ud800' },
    { text: 'x'.repeat(64 * 1024 + 1) },
    { kind: 'message', text: 'é'.repeat(8 * 1024 + 1) },
    { idempotencyId: 'x'.repeat(257) },
  ];
  for (const overrides of malformed) {
    assert.throws(() => ledger.claim(makeDelivery(overrides)), code('delivery_invalid'));
  }
  const bounded = makeDelivery({ kind: 'message', text: 'é'.repeat(8 * 1024 - 2) + '\n\r\t.' });
  assert.deepEqual(ledger.claim(bounded), { state: 'claimed' });
});

test('completed delivery replays its receipt across restart', (t) => {
  const { open } = fixture(t);
  const first = open();
  const delivery = makeDelivery();
  first.remember(makeEvent(), 'event-1');
  assert.deepEqual(first.claim(delivery), { state: 'claimed' });
  assert.deepEqual(first.claim(delivery), { state: 'blocked' });
  assert.equal(first.complete(delivery, 'provider-1'), undefined);
  first.close();

  const ledger = open();
  const receipt = { state: 'delivered', providerMessageId: 'provider-1' };
  assert.deepEqual(ledger.claim(delivery), receipt);
  ledger.complete(delivery, 'provider-1');
  assert.throws(() => ledger.complete(delivery, 'provider-2'), code('receipt_conflict'));
  assert.throws(() => ledger.release(delivery), code('claim_missing'));
  assert.deepEqual(ledger.claim(delivery), receipt);
});

test('conflicting delivery identities stay rejected in every state', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  ledger.remember(makeEvent(), 'event-1');
  ledger.remember(makeEvent({ externalEventId: 'external-2' }), 'event-2');
  const delivery = makeDelivery();
  const conflicts = [
    { text: 'changed answer' },
    { kind: 'error' },
    { deliveryId: 'delivery-2' },
    { idempotencyId: 'idempotency-2' },
    { originatingEventId: 'event-2' },
  ].map(makeDelivery);
  const rejectAll = () => {
    for (const conflict of conflicts) {
      assert.throws(() => ledger.claim(conflict), code('delivery_conflict'));
      assert.throws(() => ledger.complete(conflict, 'provider-1'), code('delivery_conflict'));
      assert.throws(() => ledger.release(conflict), code('delivery_conflict'));
    }
  };
  ledger.claim(delivery);
  rejectAll();
  ledger.release(delivery);
  rejectAll();
  assert.deepEqual(ledger.claim(delivery), { state: 'claimed' });
  ledger.complete(delivery, 'provider-1');
  rejectAll();
});

test('release permits one new claim and requires an active claim', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  const delivery = makeDelivery();
  ledger.remember(makeEvent(), 'event-1');
  assert.throws(() => ledger.release(delivery), code('claim_missing'));
  assert.throws(() => ledger.complete(delivery, 'provider-1'), code('claim_missing'));
  ledger.claim(delivery);
  assert.equal(ledger.release(delivery), undefined);
  assert.throws(() => ledger.release(delivery), code('claim_missing'));
  assert.throws(() => ledger.complete(delivery, 'provider-1'), code('claim_missing'));
  assert.deepEqual(ledger.claim(delivery), { state: 'claimed' });
  assert.deepEqual(ledger.claim(delivery), { state: 'blocked' });
});

test('invalid provider receipt leaves the claim unresolved', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  const delivery = makeDelivery();
  ledger.remember(makeEvent(), 'event-1');
  ledger.claim(delivery);
  for (const receipt of [undefined, '', 'x'.repeat(257), 'bad\nreceipt']) {
    assert.throws(() => ledger.complete(delivery, receipt), code('receipt_invalid'));
  }
  assert.deepEqual(ledger.claim(delivery), { state: 'blocked' });
});

test('concurrent ledgers grant one claim and only its owner can release it', (t) => {
  const { open } = fixture(t);
  const first = open();
  const second = open();
  const delivery = makeDelivery();
  first.remember(makeEvent(), 'event-1');
  assert.deepEqual(first.claim(delivery), { state: 'claimed' });
  assert.deepEqual(second.claim(delivery), { state: 'blocked' });
  assert.throws(() => second.release(delivery), code('claim_missing'));
  first.release(delivery);
  assert.deepEqual(second.claim(delivery), { state: 'claimed' });
  assert.throws(() => first.release(delivery), code('claim_missing'));
});

test('a killed process leaves its claim permanently blocked', (t) => {
  const { filename, open } = fixture(t);
  const delivery = makeDelivery();
  const script = `
    const [, moduleUrl, filename, now, event, delivery] = process.argv;
    const { Ledger } = await import(moduleUrl);
    const ledger = new Ledger(filename, { now: () => Number(now) });
    ledger.remember(JSON.parse(event), 'event-1');
    if (ledger.claim(JSON.parse(delivery)).state !== 'claimed') process.exit(1);
    process.kill(process.pid, 'SIGKILL');
  `;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      script,
      new URL('./ledger.mjs', import.meta.url).href,
      filename,
      String(START),
      JSON.stringify(makeEvent()),
      JSON.stringify(delivery),
    ],
    { encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const ledger = open();
  assert.deepEqual(ledger.claim(delivery), { state: 'blocked' });
  assert.throws(() => ledger.release(delivery), code('claim_missing'));
  assert.deepEqual(ledger.claim(delivery), { state: 'blocked' });
});

test('a second terminal ID cannot post another answer even after an ambiguous result', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  ledger.remember(makeEvent(), 'event-1');
  const first = makeDelivery();
  const second = makeDelivery({ deliveryId: 'second', idempotencyId: 'second' });
  assert.deepEqual(ledger.claim(first), { state: 'claimed' });
  assert.deepEqual(ledger.claim(second), { state: 'blocked' });
  ledger.release(first);
  assert.deepEqual(ledger.claim(first), { state: 'claimed' });
  ledger.complete(first, 'provider-first');
  assert.deepEqual(ledger.claim(second), { state: 'blocked' });
});

test('new interim messages are blocked once a terminal delivery exists', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  const interim = (id) =>
    makeDelivery({ kind: 'message', deliveryId: id, idempotencyId: id, text: `progress ${id}` });
  ledger.remember(makeEvent(), 'event-1');
  assert.deepEqual(ledger.claim(interim('first')), { state: 'claimed' });
  ledger.complete(interim('first'), 'provider-first');
  assert.deepEqual(ledger.claim(interim('second')), { state: 'claimed' });
  ledger.release(interim('second'));
  assert.deepEqual(ledger.claim(makeDelivery()), { state: 'claimed' });
  assert.deepEqual(ledger.claim(interim('second')), { state: 'blocked' });
  assert.deepEqual(ledger.claim(interim('third')), { state: 'blocked' });
  assert.deepEqual(ledger.claim(interim('first')), {
    state: 'delivered',
    providerMessageId: 'provider-first',
  });
});

test('events outside the routing window are rejected', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  for (const offset of [30_001, -ROUTE_TTL_MS]) {
    const event = makeEvent({ occurredAt: new Date(START + offset).toISOString() });
    assert.throws(() => ledger.remember(event, 'event-1'), code('event_expired'));
  }
  ledger.remember(makeEvent({ occurredAt: new Date(START + 30_000).toISOString() }), 'event-1');
});

test('expired routes refuse new sends but keep recorded outcomes', (t) => {
  const { clock, open } = fixture(t);
  const ledger = open();
  const other = (id) => makeDelivery({ kind: "message", deliveryId: id, idempotencyId: id });
  ledger.remember(makeEvent(), 'event-1');
  ledger.claim(other('in-flight'));
  ledger.claim(other('released'));
  ledger.release(other('released'));
  ledger.claim(makeDelivery());
  ledger.complete(makeDelivery(), 'provider-1');
  clock.now = START + ROUTE_TTL_MS;
  assert.equal(ledger.route(makeDelivery()), null);
  assert.throws(() => ledger.claim(other('new')), code('route_expired'));
  assert.throws(() => ledger.claim(other('released')), code('route_expired'));
  assert.deepEqual(ledger.claim(other('in-flight')), { state: 'blocked' });
  ledger.complete(other('in-flight'), 'provider-2');
  assert.deepEqual(ledger.claim(makeDelivery()), {
    state: 'delivered',
    providerMessageId: 'provider-1',
  });
  ledger.remember(makeEvent(), 'event-1');
  assert.equal(ledger.route(makeDelivery()), null);
});

test('pruned events cannot return even when the clock moves back', (t) => {
  const { clock, open } = fixture(t);
  const first = open();
  first.remember(makeEvent(), 'event-1');
  first.claim(makeDelivery());
  clock.now = START + RETENTION_MS;
  const later = makeEvent({
    externalEventId: 'external-2',
    occurredAt: new Date(clock.now).toISOString(),
  });
  first.remember(later, 'event-2');
  assert.throws(() => first.claim(makeDelivery()), code('route_unknown'));
  first.close();
  clock.now = START;
  const ledger = open();
  assert.throws(() => ledger.remember(makeEvent(), 'event-1'), code('event_expired'));
  assert.throws(() => ledger.claim(makeDelivery()), code('route_unknown'));
});

test('capacity fails closed without evicting recorded state', (t) => {
  const { open } = fixture(t, { maxRoutes: 1, maxDeliveries: 1 });
  const ledger = open();
  ledger.remember(makeEvent(), 'event-1');
  assert.throws(
    () => ledger.remember(makeEvent({ externalEventId: 'external-2' }), 'event-2'),
    code('capacity'),
  );
  ledger.remember(makeEvent(), 'event-1');
  ledger.claim(makeDelivery({kind:'message'}));
  const extra = makeDelivery({ deliveryId: 'delivery-2', idempotencyId: 'idempotency-2' });
  assert.throws(() => ledger.claim(extra), code('capacity'));
  ledger.release(makeDelivery({kind:'message'}));
  assert.throws(() => ledger.claim(extra), code('capacity'));
  assert.deepEqual(ledger.claim(makeDelivery({kind:'message'})), { state: 'claimed' });
});

test('a failed commit grants no claim', (t) => {
  const { filename, open } = fixture(t);
  const ledger = open();
  ledger.remember(makeEvent(), 'event-1');
  const blocker = new DatabaseSync(filename);
  try {
    blocker.exec('BEGIN');
    blocker.prepare('SELECT COUNT(*) FROM routes').get();
    assert.throws(() => ledger.claim(makeDelivery()));
    blocker.exec('ROLLBACK');
  } finally {
    blocker.close();
  }
  assert.deepEqual(ledger.claim(makeDelivery()), { state: 'claimed' });
});

test('invalid clocks, options and filenames are refused', (t) => {
  const { clock, filename, open } = fixture(t);
  const ledger = open();
  clock.now = Number.NaN;
  assert.throws(() => ledger.remember(makeEvent(), 'event-1'), code('clock_invalid'));
  for (const invalid of [undefined, '', ':memory:', 'file:ledger?mode=memory']) {
    assert.throws(() => new Ledger(invalid), code('filename_invalid'));
  }
  assert.throws(() => new Ledger(filename, { maxRoutes: Number.NaN }), code('options_invalid'));
});

test('unknown schemas are refused without modification', (t) => {
  const { filename, open } = fixture(t);
  const database = new DatabaseSync(filename);
  database.exec('CREATE TABLE unrelated (id INTEGER)');
  chmodSync(filename, 0o600);
  assert.throws(open, code('schema_unsupported'));
  database.exec('DROP TABLE unrelated; PRAGMA user_version = 99');
  assert.throws(open, code('schema_unsupported'));
  database.close();
});

test('an unrelated database keeps its journal mode and bytes', (t) => {
  const { filename, open } = fixture(t);
  for (const version of [0, 1]) {
    const database = new DatabaseSync(filename);
    database.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS unrelated (id INTEGER);
      PRAGMA user_version = ${version};
    `);
    database.close();
    chmodSync(filename, 0o600);
    const before = readFileSync(filename);
    assert.throws(open, code('schema_unsupported'));
    assert.deepEqual(readFileSync(filename), before);
  }
});

test('a private file that is not a database is refused without modification', (t) => {
  const { filename, open } = fixture(t);
  const contents = 'synthetic unrelated notes\n';
  writeFileSync(filename, contents, { mode: 0o600 });
  assert.throws(open, /not a database/);
  assert.equal(readFileSync(filename, 'utf8'), contents);
});

test('an empty private file and a linked parent directory are accepted', (t) => {
  const { directory, filename, open } = fixture(t);
  writeFileSync(filename, '', { mode: 0o600 });
  const first = open();
  first.remember(makeEvent(), 'event-1');
  first.close();
  const alias = join(directory, 'alias');
  symlinkSync(directory, alias);
  const ledger = new Ledger(join(alias, 'ledger.sqlite'), { now: () => START });
  try {
    assert.equal(ledger.route(makeDelivery()).threadId, 'thread-1');
  } finally {
    ledger.close();
  }
  assert.equal(statSync(filename).mode & 0o7777, 0o600);
});

test('existing files with other modes are refused without changing them', (t) => {
  const { filename, open } = fixture(t);
  open().close();
  const before = readFileSync(filename);
  for (const mode of [0o644, 0o640, 0o620, 0o604, 0o602, 0o700, 0o400]) {
    chmodSync(filename, mode);
    assert.throws(open, code('file_unsafe'), mode.toString(8));
    assert.equal(statSync(filename).mode & 0o7777, mode);
  }
  chmodSync(filename, 0o600);
  assert.deepEqual(readFileSync(filename), before);
  open();
});

test('a file owned by another user is refused', (t) => {
  const { filename, open } = fixture(t);
  open().close();
  const owner = statSync(filename).uid;
  const mocked = t.mock.method(process, 'geteuid', () => owner + 1);
  assert.throws(open, code('file_unsafe'));
  mocked.mock.restore();
  open();
});

test('links and directories are refused without touching their targets', (t) => {
  const { directory, filename, open } = fixture(t);
  const target = join(directory, 'target.sqlite');
  symlinkSync(target, filename);
  assert.throws(open, code('file_unsafe'));
  assert.equal(existsSync(target), false);

  new Ledger(target).close();
  const before = readFileSync(target);
  assert.throws(open, code('file_unsafe'));
  rmSync(filename);
  linkSync(target, filename);
  assert.throws(open, code('file_unsafe'));
  rmSync(filename);
  mkdirSync(filename, { mode: 0o700 });
  assert.throws(open, code('file_unsafe'));
  assert.deepEqual(readFileSync(target), before);
});

test('close is idempotent and stops later operations', (t) => {
  const { open } = fixture(t);
  const ledger = open();
  ledger.remember(makeEvent(), 'event-1');
  ledger.close();
  ledger.close();
  assert.throws(() => ledger.claim(makeDelivery()));
});

for (const [name, change] of [
  ['index columns', 'DROP INDEX deliveries_event_id; CREATE INDEX deliveries_event_id ON deliveries (event_id)'],
  ['extra column', 'ALTER TABLE routes ADD COLUMN extra TEXT'],
  ['trigger', 'CREATE TRIGGER changed AFTER INSERT ON routes BEGIN SELECT 1; END'],
]) {
  test(`the ledger rejects a changed schema with the same version and ${name}`, (t) => {
    const { filename, open } = fixture(t);
    open().close();
    const db = new DatabaseSync(filename);
    db.exec(change);
    db.close();
    const before = readFileSync(filename);
    assert.throws(open, code('schema_unsupported'));
    assert.deepEqual(readFileSync(filename), before);
  });
}
