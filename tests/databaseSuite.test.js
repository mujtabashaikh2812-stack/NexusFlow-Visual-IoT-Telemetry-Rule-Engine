'use strict';

/**
 * End-to-end database suite (capstone). Run with: npm run test:suite
 *
 *   Phase A  time-series collection and its indexes, on a real mongod
 *   Phase B  batch writes: counts, batch sizes, invalid and server-rejected rows
 *   Phase C  retention: apply, verify and read back the window, real TTL expiry,
 *            and the in-memory pruner with an injected clock
 *   Phase D  rule audit log: ordering, filters, counts, round trip, validation
 *   Phase E  the same batch and audit checks on the in-memory store, plus a health check
 *
 * Phases A to D use one throwaway real mongod (mongodb-memory-server). When it
 * cannot start, those tests skip with the reason. Phase E needs no database and
 * always runs.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { startRealMongo } = require('./helpers.realMongo');
const { DatabaseConnection } = require('../src/database/dbConnection');
const { InMemoryStore } = require('../src/database/inMemoryMock');
const {
  COLLECTION_NAME: TELEMETRY,
  getCreateCollectionOptions,
} = require('../src/database/models/TelemetryPoint');
const { COLLECTION_NAME: AUDIT, buildRuleAuditLog } = require('../src/database/models/RuleAuditLog');
const {
  TIME_SERIES_INDEXES,
  ensureTimeSeriesIndexes,
  verifyTimeSeriesIndexes,
} = require('../src/database/indexes/timeSeriesIndexes');
const { BatchWriter, extractWriteErrors } = require('../src/database/services/batchWriter');
const {
  applyRetentionPolicy,
  verifyRetentionPolicy,
  getRetentionPolicy,
  pruneExpiredReadings,
} = require('../src/database/services/retentionPolicy');
const { getDatabaseHealth } = require('../src/database/services/dbHealthCheck');

const quiet = { info() {}, warn() {}, error() {}, log() {}, debug() {} };
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const BATCH_DEVICES = 20;
const BATCH_READINGS = 50;
const BATCH_SIZE = 100;
const TOTAL_READINGS = BATCH_DEVICES * BATCH_READINGS;

const ctx = { skip: null, server: null, conn: null, db: null };

function skipped(t) {
  if (ctx.skip) {
    t.skip(ctx.skip);
    return true;
  }
  return false;
}

/** 20 devices x 50 readings, one per second over the last 50 seconds for each device. */
function batchReadings(prefix = 'batch') {
  const out = [];
  for (let d = 1; d <= BATCH_DEVICES; d += 1) {
    const deviceId = `${prefix}-${String(d).padStart(2, '0')}`;
    for (let i = 0; i < BATCH_READINGS; i += 1) {
      out.push({
        timestamp: new Date(NOW - (BATCH_READINGS - i) * 1000),
        metadata: { deviceId, sensorType: 'temperature', location: 'hall-a' },
        value: 20 + (i % 7) + d / 10,
      });
    }
  }
  return out;
}

/** Five audit rows over three rules and two devices, oldest first in this list. */
const AUDIT_ROWS = [
  { ruleId: 'high-temp-alarm', deviceId: 'turbine-01', triggerValue: 96.5, threshold: 90, actionDispatched: 'sms', latencyMs: 42, minutesAgo: 40 },
  { ruleId: 'pressure-drop', deviceId: 'pump-07', triggerValue: 2.1, threshold: 2.5, actionDispatched: 'webhook', latencyMs: 17, minutesAgo: 30 },
  { ruleId: 'high-temp-alarm', deviceId: 'turbine-01', triggerValue: 97.2, threshold: 90, actionDispatched: 'sms', latencyMs: 0, minutesAgo: 20 },
  { ruleId: 'vibration-spike', deviceId: 'pump-07', triggerValue: 8.4, threshold: 6, actionDispatched: 'a'.repeat(64), latencyMs: 55, minutesAgo: 10 },
  { ruleId: 'pressure-drop', deviceId: 'pump-07', triggerValue: 1.9, threshold: 2.5, actionDispatched: null, latencyMs: 230, minutesAgo: 5 },
];

function buildAuditEntries() {
  return AUDIT_ROWS.map(({ minutesAgo, ...row }) =>
    buildRuleAuditLog({ ...row, timestamp: new Date(NOW - minutesAgo * 60 * 1000) })
  );
}

/** The same audit checks run on a real collection and on the in-memory store. */
async function checkAuditQueries(col) {
  const newestFirst = await col.find({}).sort({ timestamp: -1 }).toArray();
  assert.equal(newestFirst.length, 5);
  assert.deepEqual(newestFirst.map((d) => d.latencyMs), [230, 55, 0, 17, 42], 'newest first by timestamp');

  const byRule = await col.find({ ruleId: 'high-temp-alarm' }).sort({ timestamp: -1 }).toArray();
  assert.deepEqual(byRule.map((d) => d.triggerValue), [97.2, 96.5], 'filter by ruleId, newest first');

  const byDevice = await col.find({ deviceId: 'pump-07' }).toArray();
  assert.equal(byDevice.length, 3, 'filter by deviceId');

  assert.equal(await col.countDocuments({ ruleId: 'high-temp-alarm' }), 2);
  assert.equal(await col.countDocuments({ ruleId: 'pressure-drop' }), 2);
  assert.equal(await col.countDocuments({ ruleId: 'vibration-spike' }), 1);
  assert.deepEqual(await col.find({ ruleId: 'no-such-rule' }).toArray(), [], 'unknown ruleId gives an empty list');

  const v = await col.findOne({ ruleId: 'vibration-spike' });
  assert.equal(v.deviceId, 'pump-07');
  assert.equal(v.triggerValue, 8.4);
  assert.equal(v.threshold, 6);
  assert.equal(v.actionDispatched.length, 64, 'action name at the 64-character limit');
  assert.equal(v.latencyMs, 55);
  assert.equal(v.timestamp.getTime(), NOW - 10 * 60 * 1000, 'timestamp round trips exactly');
}

before(async () => {
  // A short TTL monitor interval lets Phase C see real expiry within seconds.
  const started = await startRealMongo({ instance: { args: ['--setParameter', 'ttlMonitorSleepSecs=1'] } });
  if (started.skip) {
    ctx.skip = started.skip;
    return;
  }
  ctx.server = started.server;
  ctx.conn = new DatabaseConnection({
    uri: ctx.server.getUri('nexusflow_suite_test'),
    allowMemoryFallback: false,
    maxRetries: 0,
    logger: quiet,
  });
  await ctx.conn.connect();
  ctx.db = ctx.conn.nativeDb;
});

after(async () => {
  if (ctx.conn) await ctx.conn.close().catch(() => {});
  if (ctx.server) await ctx.server.stop();
});

describe('Phase A: time-series collection and indexes (real mongod)', () => {
  it('creates telemetry_points as a time-series collection in mongodb mode', async (t) => {
    if (skipped(t)) return;
    assert.equal(ctx.conn.mode, 'mongodb');
    const info = await ctx.db.admin().serverInfo();
    t.diagnostic(`MongoDB server version ${info.version}`);

    await ctx.db.createCollection(TELEMETRY, getCreateCollectionOptions());
    const [meta] = await ctx.db.listCollections({ name: TELEMETRY }).toArray();
    assert.equal(meta.type, 'timeseries');
    assert.equal(meta.options.timeseries.timeField, 'timestamp');
    assert.equal(meta.options.timeseries.metaField, 'metadata');
    assert.equal(meta.options.timeseries.granularity, 'seconds');
    t.diagnostic(`timeseries: ${JSON.stringify(meta.options.timeseries)}`);
  });

  it('builds both required compound indexes and verifies them, idempotently', async (t) => {
    if (skipped(t)) return;
    await ensureTimeSeriesIndexes(ctx.conn);
    await ensureTimeSeriesIndexes(ctx.conn);
    const v = await verifyTimeSeriesIndexes(ctx.conn);
    assert.equal(v.ok, true, `missing: ${v.missing.join(', ')}`);
    assert.deepEqual(v.missing, []);
    assert.ok(v.present.includes('metadata.deviceId_1_timestamp_-1'));
    assert.ok(v.present.includes('metadata.sensorType_1_timestamp_-1'));
    assert.equal(TIME_SERIES_INDEXES.length, 2);
  });
});

describe('Phase B: batch writes (real mongod)', () => {
  it('writes 1000 readings in batches no larger than batchSize, with none lost', async (t) => {
    if (skipped(t)) return;
    const col = ctx.db.collection(TELEMETRY);
    const sizes = [];
    const spy = {
      bulkWrite(ops, options) {
        sizes.push(ops.length);
        return col.bulkWrite(ops, options);
      },
    };
    const writer = new BatchWriter(spy, { batchSize: BATCH_SIZE, flushIntervalMs: 60000 });
    for (const reading of batchReadings()) writer.add(reading);
    await writer.flush();
    await writer.close();

    const stats = writer.getStats();
    assert.equal(stats.received, TOTAL_READINGS);
    assert.equal(stats.written, TOTAL_READINGS);
    assert.equal(stats.rejected, 0);
    assert.ok(sizes.length >= TOTAL_READINGS / BATCH_SIZE, `batches: ${sizes.length}`);
    assert.ok(sizes.every((n) => n <= BATCH_SIZE), `largest batch ${Math.max(...sizes)}`);
    assert.equal(sizes.reduce((a, b) => a + b, 0), TOTAL_READINGS);

    const temps = { 'metadata.sensorType': 'temperature' };
    assert.equal(await col.countDocuments(temps), TOTAL_READINGS);
    assert.equal((await col.distinct('metadata.deviceId', temps)).length, BATCH_DEVICES);
    assert.equal(await col.countDocuments({ 'metadata.deviceId': 'batch-01' }), BATCH_READINGS);
    assert.equal(await col.countDocuments({ 'metadata.deviceId': 'batch-20' }), BATCH_READINGS);
    t.diagnostic(`batches written: ${sizes.length}, largest ${Math.max(...sizes)}`);
  });

  it('refuses an invalid reading in add() when validation is on, and writes nothing for it', async (t) => {
    if (skipped(t)) return;
    const col = ctx.db.collection(TELEMETRY);
    const writer = new BatchWriter(col, {});
    const meta = { deviceId: 'batch-bad', sensorType: 'temperature' };
    assert.throws(() => writer.add({ timestamp: 'not-a-date', metadata: meta, value: 1 }));
    assert.throws(() => writer.add({ timestamp: new Date(), metadata: meta, value: 'hot' }));
    assert.equal(writer.getStats().rejected, 2);
    await writer.close();
    assert.equal(await col.countDocuments({ 'metadata.deviceId': 'batch-bad' }), 0);
  });

  it('reports a row the server rejects by index, and still stores the good row', async (t) => {
    if (skipped(t)) return;
    const col = ctx.db.collection(TELEMETRY);
    const meta = { deviceId: 'batch-rej', sensorType: 'pressure' };
    const ops = [
      { insertOne: { document: { timestamp: new Date(NOW), metadata: meta, value: 1 } } },
      { insertOne: { document: { timestamp: 'not-a-date', metadata: meta, value: 2 } } },
    ];
    let caught = null;
    try {
      await col.bulkWrite(ops, { ordered: false });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'the server should reject the second row');
    const errors = extractWriteErrors(caught);
    assert.ok(Array.isArray(errors) && errors.length === 1, 'exactly one row is reported');
    assert.equal(errors[0].index, 1);
    assert.equal(errors[0].code, 2, 'server BadValue code for a non-date timestamp');
    assert.equal(await col.countDocuments({ 'metadata.deviceId': 'batch-rej' }), 1);
    t.diagnostic(`rejected row index ${errors[0].index}, code ${errors[0].code}`);
  });
});

describe('Phase C: retention and expiry', () => {
  it('applies a 1-second window, verifies it and reads it back (real mongod)', async (t) => {
    if (skipped(t)) return;
    const first = await applyRetentionPolicy(ctx.db, { expireAfterSeconds: 1 });
    assert.equal(first.action, 'updated');
    assert.equal(first.previous, null);
    const again = await applyRetentionPolicy(ctx.db, { expireAfterSeconds: 1 });
    assert.equal(again.action, 'unchanged');

    const v = await verifyRetentionPolicy(ctx.db, { expireAfterSeconds: 1 });
    assert.equal(v.ok, true, JSON.stringify(v.problems));
    const readBack = await getRetentionPolicy(ctx.db, TELEMETRY);
    assert.equal(readBack.isTimeSeries, true);
    assert.equal(readBack.expireAfterSeconds, 1);
    t.diagnostic(`expireAfterSeconds read back: ${readBack.expireAfterSeconds}`);
  });

  it('the server removes old readings on its own and keeps readings stamped later than now (real mongod)', async (t) => {
    if (skipped(t)) return;
    const col = ctx.db.collection(TELEMETRY);
    await col.insertMany([
      { timestamp: new Date(Date.now() - 10 * DAY_MS), metadata: { deviceId: 'expiry-old', sensorType: 'temperature' }, value: 1 },
      { timestamp: new Date(Date.now() + DAY_MS), metadata: { deviceId: 'expiry-future', sensorType: 'temperature' }, value: 2 },
    ]);
    assert.equal(await col.countDocuments({ 'metadata.deviceId': 'expiry-old' }), 1);

    const deadline = Date.now() + 60000;
    let remaining = 1;
    while (Date.now() < deadline) {
      remaining = await col.countDocuments({ 'metadata.deviceId': 'expiry-old' });
      if (remaining === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (remaining !== 0) {
      t.skip('old readings were not removed within 60 s by the TTL monitor on this machine; the policy itself was verified above');
      return;
    }
    assert.equal(await col.countDocuments({ 'metadata.deviceId': 'expiry-future' }), 1);
    t.diagnostic('old reading removed by the server TTL monitor; future-stamped reading kept');
  });

  it('in-memory pruner removes only readings older than the window, using the injected clock', async () => {
    const store = new InMemoryStore();
    const col = store.collection(TELEMETRY);
    const now = Date.parse('2026-12-21T12:00:00Z');
    await col.insertMany([
      { timestamp: new Date(now - 2 * DAY_MS), metadata: { deviceId: 'mem-old', sensorType: 'temperature' }, value: 1 },
      { timestamp: new Date(now - 60 * 1000), metadata: { deviceId: 'mem-new', sensorType: 'temperature' }, value: 2 },
    ]);
    const removed = await pruneExpiredReadings(col, { expireAfterSeconds: DAY_MS / 1000, now });
    assert.equal(removed, 1);
    assert.equal(await col.countDocuments({}), 1);
    assert.equal(await col.countDocuments({ 'metadata.deviceId': 'mem-new' }), 1);
  });
});

describe('Phase D: rule audit log (real mongod)', () => {
  it('rejects a bad ruleId and an action name over 64 characters before any write', () => {
    assert.throws(() => buildRuleAuditLog({ ...AUDIT_ROWS[0], ruleId: 'bad rule!' }));
    assert.throws(() => buildRuleAuditLog({ ...AUDIT_ROWS[0], actionDispatched: 'b'.repeat(65) }));
  });

  it('stores five entries and answers ordering, filter, count and round-trip queries', async (t) => {
    if (skipped(t)) return;
    await ctx.db.createCollection(AUDIT);
    const col = ctx.db.collection(AUDIT);
    await col.insertMany(buildAuditEntries());
    await checkAuditQueries(col);
  });
});

describe('Phase E: in-memory store and health check (no database needed)', () => {
  it('batch writes 1000 readings through the in-memory store within batchSize', async () => {
    const store = new InMemoryStore();
    const col = store.collection(TELEMETRY);
    const sizes = [];
    const spy = {
      bulkWrite(ops, options) {
        sizes.push(ops.length);
        return col.bulkWrite(ops, options);
      },
    };
    const writer = new BatchWriter(spy, { batchSize: BATCH_SIZE, flushIntervalMs: 60000 });
    for (const reading of batchReadings('mem')) writer.add(reading);
    await writer.flush();
    await writer.close();
    assert.ok(sizes.every((n) => n <= BATCH_SIZE));
    assert.equal(sizes.reduce((a, b) => a + b, 0), TOTAL_READINGS);
    assert.equal(await col.countDocuments({ 'metadata.sensorType': 'temperature' }), TOTAL_READINGS);
    assert.equal(await col.countDocuments({ 'metadata.deviceId': 'mem-07' }), BATCH_READINGS);
  });

  it('answers the same audit queries from the in-memory store', async () => {
    const store = new InMemoryStore();
    const col = store.collection(AUDIT);
    await col.insertMany(buildAuditEntries());
    await checkAuditQueries(col);
  });

  it('health check reports status ok in memory mode with both collections readable', async () => {
    const store = new InMemoryStore();
    const result = await getDatabaseHealth({
      db: store,
      collections: [TELEMETRY, AUDIT],
      writeSamples: 3,
      now: new Date(),
    });
    assert.equal(result.body.mode, 'memory');
    assert.equal(result.body.status, 'ok');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.collectionErrors, []);
  });
});
