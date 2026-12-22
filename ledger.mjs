import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { normalizeTimestamp } from './protocol.mjs';

const PROTOCOL_VERSION = 'orka.gateway.v1';
const SCHEMA_VERSION = 1;
const HOUR_MS = 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 30 * 1000;
const MAX_IDENTITY_BYTES = 256;
const MAX_METADATA_ENTRIES = 32;
const BUSY_TIMEOUT_MS = 2000;
const FILE_MODE = 0o600;
const PERMISSION_BITS = 0o7777;
const TERMINAL_KINDS = new Set(['final', 'error']);
const TEXT_LIMITS = new Map([
  ['message', 16 * 1024],
  ['final', 64 * 1024],
  ['error', 64 * 1024],
]);
const EVENT_FIELDS = new Set([
  'protocolVersion',
  'externalEventId',
  'eventType',
  'accountId',
  'contextId',
  'threadId',
  'sender',
  'text',
  'replyTarget',
  'occurredAt',
  'receivedAt',
  'metadata',
]);
const SENDER_FIELDS = new Set(['id', 'displayName']);
const METADATA_KEY = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const CONTROL = /\p{Cc}/u;
const TEXT_CONTROL = /[^\P{Cc}\n\r\t]/u;

const SCHEMA = `
  CREATE TABLE meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    pruned_through INTEGER NOT NULL
  ) STRICT;
  INSERT INTO meta (id, pruned_through) VALUES (1, 0);
  CREATE TABLE routes (
    event_id TEXT PRIMARY KEY,
    external_event_id TEXT NOT NULL UNIQUE,
    identity TEXT NOT NULL,
    event_json TEXT NOT NULL,
    occurred_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX routes_occurred_at ON routes (occurred_at);
  CREATE TABLE deliveries (
    delivery_id TEXT PRIMARY KEY,
    idempotency_id TEXT NOT NULL UNIQUE,
    event_id TEXT NOT NULL REFERENCES routes (event_id) ON DELETE CASCADE,
    digest TEXT NOT NULL,
    terminal INTEGER NOT NULL CHECK (terminal IN (0, 1)),
    state TEXT NOT NULL CHECK (state IN ('claimed', 'released', 'delivered')),
    owner TEXT NOT NULL,
    provider_message_id TEXT,
    CHECK ((state = 'delivered') = (provider_message_id IS NOT NULL))
  ) STRICT;
  CREATE INDEX deliveries_event_id ON deliveries (event_id, terminal);
  PRAGMA user_version = ${SCHEMA_VERSION};
`;

function schemaDefinition(db) {
  const rows = db.prepare(`
    SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_*'
    ORDER BY type, name
  `).all();
  return JSON.stringify(rows);
}

function expectedSchema() {
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(SCHEMA);
    return schemaDefinition(reference);
  } finally {
    reference.close();
  }
}

let knownSchema;

export const ROUTE_TTL_MS = 72 * HOUR_MS;
export const RETENTION_MS = 30 * 24 * HOUR_MS;
export const MAX_ROUTES = 100_000;
export const MAX_DELIVERIES = 200_000;

export class LedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBoundedString(value) {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    Buffer.byteLength(value) <= MAX_IDENTITY_BYTES &&
    !CONTROL.test(value)
  );
}

function isIdentity(value) {
  return isBoundedString(value) && value !== '' && value === value.trim();
}

function requireEvent(condition) {
  if (!condition) {
    throw new LedgerError('event_invalid', 'gateway event is invalid');
  }
}

function requireDelivery(condition) {
  if (!condition) {
    throw new LedgerError('delivery_invalid', 'gateway delivery is invalid');
  }
}

function timestamp(value) {
  requireEvent(typeof value === 'string');
  try {
    return Date.parse(normalizeTimestamp(value, 'timestamp'));
  } catch {
    throw new LedgerError('event_invalid', 'gateway event is invalid');
  }
}

function normalizeMetadata(metadata) {
  requireEvent(isRecord(metadata));
  const entries = Object.entries(metadata);
  requireEvent(entries.length <= MAX_METADATA_ENTRIES);
  for (const [key, value] of entries) {
    requireEvent(isIdentity(key) && METADATA_KEY.test(key) && isBoundedString(value));
  }
  return Object.fromEntries(entries.sort(([left], [right]) => (left < right ? -1 : 1)));
}

function normalizeEvent(event) {
  requireEvent(isRecord(event) && Object.keys(event).every((key) => EVENT_FIELDS.has(key)));
  requireEvent(event.protocolVersion === PROTOCOL_VERSION && event.eventType === 'text');
  requireEvent(isRecord(event.sender));
  requireEvent(Object.keys(event.sender).every((key) => SENDER_FIELDS.has(key)));
  const required = [
    event.externalEventId,
    event.accountId,
    event.contextId,
    event.threadId,
    event.replyTarget,
    event.sender.id,
  ];
  requireEvent(required.every(isIdentity));
  const occurredAt = timestamp(event.occurredAt);
  const route = {
    protocolVersion: event.protocolVersion,
    externalEventId: event.externalEventId,
    eventType: event.eventType,
    accountId: event.accountId,
    contextId: event.contextId,
    threadId: event.threadId,
    sender: { id: event.sender.id },
    replyTarget: event.replyTarget,
    occurredAt: event.occurredAt,
  };
  if (event.metadata !== undefined) {
    route.metadata = normalizeMetadata(event.metadata);
  }
  const identity = digest({ ...route, occurredAt });
  if (event.receivedAt !== undefined) {
    requireEvent(timestamp(event.receivedAt) >= occurredAt);
    route.receivedAt = event.receivedAt;
  }
  return { route, identity, occurredAt };
}

function normalizeDelivery(delivery) {
  requireDelivery(isRecord(delivery) && delivery.protocolVersion === PROTOCOL_VERSION);
  const {
    deliveryId,
    idempotencyId,
    originatingEventId,
    accountId,
    contextId,
    threadId,
    replyTarget,
    kind,
    text,
  } = delivery;
  const identities = [
    deliveryId,
    idempotencyId,
    originatingEventId,
    accountId,
    contextId,
    threadId,
    replyTarget,
  ];
  requireDelivery(identities.every(isIdentity));
  requireDelivery(TEXT_LIMITS.has(kind));
  requireDelivery(typeof text === 'string' && text !== '' && text.isWellFormed());
  requireDelivery(Buffer.byteLength(text) <= TEXT_LIMITS.get(kind) && !TEXT_CONTROL.test(text));
  return {
    deliveryId,
    idempotencyId,
    originatingEventId,
    accountId,
    contextId,
    threadId,
    replyTarget,
    terminal: TERMINAL_KINDS.has(kind),
    digest: digest([PROTOCOL_VERSION, ...identities, kind, text]),
  };
}

function freezeRoute(route) {
  Object.freeze(route.sender);
  if (route.metadata !== undefined) {
    Object.freeze(route.metadata);
  }
  return Object.freeze(route);
}

function createFile(path) {
  try {
    closeSync(openSync(path, 'wx', FILE_MODE));
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  }
}

function requirePrivateFile(path) {
  const stats = lstatSync(path);
  if (
    !stats.isFile() ||
    stats.nlink !== 1 ||
    stats.uid !== process.geteuid() ||
    (stats.mode & PERMISSION_BITS) !== FILE_MODE
  ) {
    throw new LedgerError(
      'file_unsafe',
      'ledger requires a regular file with one link, mode 0600 and the current owner',
    );
  }
}

function openDatabase(filename) {
  if (
    typeof filename !== 'string' ||
    filename.trim() === '' ||
    filename.includes('\0') ||
    filename === ':memory:' ||
    filename.toLowerCase().startsWith('file:')
  ) {
    throw new LedgerError('filename_invalid', 'ledger requires a durable database file');
  }
  const path = resolve(filename);
  createFile(path);
  requirePrivateFile(path);
  return new DatabaseSync(path, {
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
    timeout: BUSY_TIMEOUT_MS,
  });
}

export class Ledger {
  #db;
  #now;
  #maxRoutes;
  #maxDeliveries;
  #owner = randomUUID();
  #sql;

  constructor(
    filename,
    { now = Date.now, maxRoutes = MAX_ROUTES, maxDeliveries = MAX_DELIVERIES } = {},
  ) {
    const limits = [maxRoutes, maxDeliveries];
    if (
      typeof now !== 'function' ||
      !limits.every((limit) => Number.isSafeInteger(limit) && limit > 0)
    ) {
      throw new LedgerError('options_invalid', 'ledger options are invalid');
    }
    this.#now = now;
    this.#maxRoutes = maxRoutes;
    this.#maxDeliveries = maxDeliveries;
    this.#db = openDatabase(filename);
    try {
      this.#db.exec(`
        PRAGMA trusted_schema = OFF;
        PRAGMA secure_delete = ON;
        PRAGMA synchronous = EXTRA;
        PRAGMA fullfsync = ON;
      `);
      this.#transaction(() => this.#schemaVersion());
      this.#db.exec('PRAGMA journal_mode = DELETE');
      this.#transaction(() => this.#initialize());
      this.#sql = this.#prepare();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  remember(event, eventId) {
    requireEvent(isIdentity(eventId));
    const { route, identity, occurredAt } = normalizeEvent(event);
    this.#transaction(() => {
      const now = this.#clock();
      this.#prune(now);
      const existing = this.#sql.findRoutes.all(eventId, route.externalEventId);
      if (existing.length > 0) {
        if (existing.some((row) => row.event_id !== eventId || row.identity !== identity)) {
          throw new LedgerError('route_conflict', 'gateway event conflicts with its recorded route');
        }
        return;
      }
      if (
        occurredAt > now + MAX_FUTURE_SKEW_MS ||
        occurredAt <= now - ROUTE_TTL_MS ||
        occurredAt <= this.#sql.prunedThrough.get().pruned_through
      ) {
        throw new LedgerError('event_expired', 'gateway event is outside the routing window');
      }
      if (this.#sql.countRoutes.get().total >= this.#maxRoutes) {
        throw new LedgerError('capacity', 'ledger route capacity reached');
      }
      this.#sql.insertRoute.run(
        eventId,
        route.externalEventId,
        identity,
        JSON.stringify(route),
        occurredAt,
      );
    });
  }

  route(delivery) {
    const match = this.#matchRoute(delivery);
    return match === null || this.#expired(match, this.#clock()) ? null : freezeRoute(match.route);
  }

  claim(delivery) {
    const request = normalizeDelivery(delivery);
    return this.#transaction(() => {
      const now = this.#clock();
      this.#prune(now);
      const match = this.#matchRoute(request);
      if (match === null) {
        throw new LedgerError('route_unknown', 'gateway delivery has no recorded route');
      }
      const existing = this.#findDelivery(request);
      if (existing?.state === 'delivered') {
        return { state: 'delivered', providerMessageId: existing.provider_message_id };
      }
      if (existing?.state === 'claimed') {
        return { state: 'blocked' };
      }
      if (this.#expired(match, now)) {
        throw new LedgerError('route_expired', 'gateway delivery route has expired');
      }
      if (
        (!request.terminal || existing === null) &&
        this.#sql.findTerminal.get(request.originatingEventId) !== undefined
      ) {
        return { state: 'blocked' };
      }
      if (existing !== null) {
        this.#sql.reclaim.run(this.#owner, request.deliveryId);
        return { state: 'claimed' };
      }
      if (this.#sql.countDeliveries.get().total >= this.#maxDeliveries) {
        throw new LedgerError('capacity', 'ledger delivery capacity reached');
      }
      this.#sql.insertDelivery.run(
        request.deliveryId,
        request.idempotencyId,
        request.originatingEventId,
        request.digest,
        request.terminal ? 1 : 0,
        this.#owner,
      );
      return { state: 'claimed' };
    });
  }

  complete(delivery, providerMessageId) {
    const request = normalizeDelivery(delivery);
    if (!isIdentity(providerMessageId)) {
      throw new LedgerError('receipt_invalid', 'provider message identity is invalid');
    }
    this.#transaction(() => {
      const existing = this.#findDelivery(request);
      if (existing?.state === 'delivered') {
        if (existing.provider_message_id !== providerMessageId) {
          throw new LedgerError('receipt_conflict', 'gateway delivery already has another receipt');
        }
        return;
      }
      if (existing?.state !== 'claimed') {
        throw new LedgerError('claim_missing', 'gateway delivery is not claimed');
      }
      this.#sql.complete.run(providerMessageId, request.deliveryId);
    });
  }

  release(delivery) {
    const request = normalizeDelivery(delivery);
    this.#transaction(() => {
      const existing = this.#findDelivery(request);
      if (existing?.state !== 'claimed' || existing.owner !== this.#owner) {
        throw new LedgerError('claim_missing', 'gateway delivery is not claimed by this ledger');
      }
      this.#sql.release.run(request.deliveryId);
    });
  }

  close() {
    if (this.#db.isOpen) {
      this.#db.close();
    }
  }

  #schemaVersion() {
    const version = this.#db.prepare('PRAGMA user_version').get().user_version;
    const supported = version === SCHEMA_VERSION
      ? schemaDefinition(this.#db) === (knownSchema ??= expectedSchema())
      : version === 0 && !this.#db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    if (!supported) {
      throw new LedgerError('schema_unsupported', 'ledger database schema is unsupported');
    }
    return version;
  }

  #initialize() {
    if (this.#schemaVersion() !== SCHEMA_VERSION) {
      this.#db.exec(SCHEMA);
    }
  }

  #prepare() {
    const statements = {
      prunedThrough: 'SELECT pruned_through FROM meta WHERE id = 1',
      setPrunedThrough: 'UPDATE meta SET pruned_through = MAX(pruned_through, ?) WHERE id = 1',
      newestPrunable: 'SELECT MAX(occurred_at) AS newest FROM routes WHERE occurred_at <= ?',
      pruneRoutes: 'DELETE FROM routes WHERE occurred_at <= ?',
      findRoutes: 'SELECT event_id, identity FROM routes WHERE event_id = ? OR external_event_id = ?',
      getRoute: 'SELECT event_json, occurred_at FROM routes WHERE event_id = ?',
      countRoutes: 'SELECT COUNT(*) AS total FROM routes',
      insertRoute: `INSERT INTO routes
        (event_id, external_event_id, identity, event_json, occurred_at) VALUES (?, ?, ?, ?, ?)`,
      findDeliveries: `SELECT digest, state, owner, provider_message_id FROM deliveries
        WHERE delivery_id = ? OR idempotency_id = ?`,
      findTerminal: 'SELECT 1 FROM deliveries WHERE event_id = ? AND terminal = 1 LIMIT 1',
      countDeliveries: 'SELECT COUNT(*) AS total FROM deliveries',
      insertDelivery: `INSERT INTO deliveries
        (delivery_id, idempotency_id, event_id, digest, terminal, state, owner)
        VALUES (?, ?, ?, ?, ?, 'claimed', ?)`,
      reclaim: "UPDATE deliveries SET state = 'claimed', owner = ? WHERE delivery_id = ?",
      complete: `UPDATE deliveries SET state = 'delivered', provider_message_id = ?
        WHERE delivery_id = ?`,
      release: "UPDATE deliveries SET state = 'released' WHERE delivery_id = ?",
    };
    return Object.fromEntries(
      Object.entries(statements).map(([name, sql]) => [name, this.#db.prepare(sql)]),
    );
  }

  #clock() {
    const now = this.#now();
    if (!Number.isSafeInteger(now)) {
      throw new LedgerError('clock_invalid', 'ledger clock is invalid');
    }
    return now;
  }

  #expired(match, now) {
    return match.occurredAt <= now - ROUTE_TTL_MS;
  }

  #matchRoute(delivery) {
    if (!isIdentity(delivery?.originatingEventId)) {
      return null;
    }
    const row = this.#sql.getRoute.get(delivery.originatingEventId);
    if (row === undefined) {
      return null;
    }
    const route = JSON.parse(row.event_json);
    const matches = ['accountId', 'contextId', 'threadId', 'replyTarget'].every(
      (field) => delivery[field] === route[field],
    );
    return matches ? { route, occurredAt: row.occurred_at } : null;
  }

  #findDelivery(request) {
    const rows = this.#sql.findDeliveries.all(request.deliveryId, request.idempotencyId);
    if (rows.some((row) => row.digest !== request.digest)) {
      throw new LedgerError('delivery_conflict', 'gateway delivery conflicts with its recorded claim');
    }
    return rows[0] ?? null;
  }

  #prune(now) {
    const cutoff = now - RETENTION_MS;
    const { newest } = this.#sql.newestPrunable.get(cutoff);
    if (newest !== null) {
      this.#sql.setPrunedThrough.run(newest);
      this.#sql.pruneRoutes.run(cutoff);
    }
  }

  #transaction(operation) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) {
        this.#db.exec('ROLLBACK');
      }
      throw error;
    }
  }
}
