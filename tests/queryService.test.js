'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  DEFAULT_MINUTES,
  MAX_MINUTES,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  getRecentReadings,
  createQueryService
} = require('../src/database/services/queryService');
const { COLLECTION_NAME, getTelemetryPointModel, buildTelemetryDocument } = require('../src/database/models/TelemetryPoint');
const { ensureTimeSeriesIndexes } = require('../src/database/indexes/timeSeriesIndexes');
const { DatabaseConnection } = require('../src/database/dbConnection');
const { InMemoryStore } = require('../src/database/inMemoryMock');
const { startRealMongo } = require('./helpers.realMongo');

const DEVICE_INDEX = 'metadata.deviceId_1_timestamp_-1';
const NOW = new Date('2026-11-23T12:00:00.000Z');
const quiet = { info() {}, warn() {}, error() {}, log() {} };

/** The reading taken `secondsAgo` seconds before NOW. */
const at = (secondsAgo) => new Date(NOW.getTime() - secondsAgo * 1000);

const reading = (deviceId, sensorType, secondsAgo, value, unit) =>
  buildTelemetryDocument({
    timestamp: at(secondsAgo),
    metadata: { deviceId, sensorType },
    value,
    ...(unit === undefined ? {} : { unit })
  });

/**
 * In-memory collection with: pump-01 pressure readings at 400 s (value 1),
 * 300 s (value 5, the window edge), 290 s (value 2), 120 s (value 3, no unit)
 * and 0 s (value 4); plus a pump-01 temperature and a pump-02 pressure reading
 * taken 60 s ago, which must never show up in pump-01 pressure results.
 */
async function seededCollection() {
  const col = new InMemoryStore().collection(COLLECTION_NAME);
  await col.insertMany([
    reading('pump-01', 'pressure', 400, 1, 'bar'),
    reading('pump-01', 'pressure', 300, 5, 'bar'),
    reading('pump-01', 'pressure', 290, 2, 'bar'),
    reading('pump-01', 'pressure', 120, 3),
    reading('pump-01', 'pressure', 0, 4, 'bar'),
    reading('pump-01', 'temperature', 60, 70, 'C'),
    reading('pump-02', 'pressure', 60, 9, 'bar')
  ]);
  return col;
}

/** Wraps a collection and counts find() calls, to prove a bad request never reaches the database. */
function spyCollection(col) {
  const spy = { finds: 0 };
  spy.collection = {
    find: (filter) => {
      spy.finds++;
      return col.find(filter);
    }
  };
  return spy;
}

// ---------------------------------------------------------------- defaults

test('chart defaults follow the sheet: five minutes, bounded result size', () => {
  assert.equal(DEFAULT_MINUTES, 5);
  assert.equal(MAX_MINUTES, 1440);
  assert.equal(DEFAULT_LIMIT, 10000);
  assert.equal(MAX_LIMIT, 100000);
});

// ---------------------------------------------------------------- results

test('returns the last five minutes of one device and sensor type, oldest first, ready to plot', async () => {
  const col = await seededCollection();
  const rows = await getRecentReadings(col, 'pump-01', 'pressure', undefined, { now: NOW });
  assert.deepEqual(rows.map((r) => r.value), [5, 2, 3, 4]); // 300 s edge included, 400 s and other series left out
  assert.deepEqual(rows.map((r) => r.unit), ['bar', 'bar', null, 'bar']);
  assert.ok(rows.every((r) => r.timestamp instanceof Date));
  assert.deepEqual(Object.keys(rows[0]).sort(), ['timestamp', 'unit', 'value']);
  assert.equal(rows[0].timestamp.toISOString(), '2026-11-23T11:55:00.000Z');
  assert.equal(rows[3].timestamp.toISOString(), '2026-11-23T12:00:00.000Z');
});

test('the minutes argument sets the window, and fractions of a minute are allowed', async () => {
  const col = await seededCollection();
  const tenMinutes = await getRecentReadings(col, 'pump-01', 'pressure', 10, { now: NOW });
  assert.deepEqual(tenMinutes.map((r) => r.value), [1, 5, 2, 3, 4]);
  const halfMinute = await getRecentReadings(col, 'pump-01', 'pressure', 0.5, { now: NOW });
  assert.deepEqual(halfMinute.map((r) => r.value), [4]);
});

test('the limit keeps the newest readings and still returns them oldest first', async () => {
  const col = await seededCollection();
  const rows = await getRecentReadings(col, 'pump-01', 'pressure', 5, { now: NOW, limit: 2 });
  assert.deepEqual(rows.map((r) => r.value), [3, 4]);
});

test('a device or sensor with no readings in the window gives an empty list', async () => {
  const col = await seededCollection();
  assert.deepEqual(await getRecentReadings(col, 'pump-09', 'pressure', 5, { now: NOW }), []);
  assert.deepEqual(await getRecentReadings(col, 'pump-01', 'humidity', 5, { now: NOW }), []);
  assert.deepEqual(await getRecentReadings(col, 'pump-02', 'pressure', 0.5, { now: NOW }), []);
});

test('the window ends at the current time when no fixed time is given', async () => {
  const col = new InMemoryStore().collection(COLLECTION_NAME);
  await col.insertMany([
    buildTelemetryDocument({ timestamp: new Date(Date.now() - 60000), metadata: { deviceId: 'pump-01', sensorType: 'pressure' }, value: 7 }),
    buildTelemetryDocument({ timestamp: new Date(Date.now() - 3600000), metadata: { deviceId: 'pump-01', sensorType: 'pressure' }, value: 8 })
  ]);
  const rows = await getRecentReadings(col, 'pump-01', 'pressure');
  assert.deepEqual(rows.map((r) => r.value), [7]);
});

// ---------------------------------------------------------------- bad input

test('bad input is refused before any database call is made', async () => {
  const spy = spyCollection(await seededCollection());
  const refuses = (args, ErrorType = TypeError) =>
    assert.rejects(() => getRecentReadings(spy.collection, ...args), ErrorType);

  // deviceId: must be a plain device ID
  await refuses(['', 'pressure', 5]);
  await refuses(['bad device', 'pressure', 5]);
  await refuses([undefined, 'pressure', 5]);
  await refuses([42, 'pressure', 5]);
  // sensorType: plain text of 1 to 64 characters
  await refuses(['pump-01', '', 5]);
  await refuses(['pump-01', '   ', 5]);
  await refuses(['pump-01', 'x'.repeat(65), 5]);
  await refuses(['pump-01', undefined, 5]);
  // minutes: a number above 0 and at most 1440
  await refuses(['pump-01', 'pressure', 0], RangeError);
  await refuses(['pump-01', 'pressure', -1], RangeError);
  await refuses(['pump-01', 'pressure', NaN], RangeError);
  await refuses(['pump-01', 'pressure', Infinity], RangeError);
  await refuses(['pump-01', 'pressure', '5'], RangeError);
  await refuses(['pump-01', 'pressure', MAX_MINUTES + 1], RangeError);
  // limit: a whole number from 1 to 100000
  await assert.rejects(() => getRecentReadings(spy.collection, 'pump-01', 'pressure', 5, { limit: 0 }), RangeError);
  await assert.rejects(() => getRecentReadings(spy.collection, 'pump-01', 'pressure', 5, { limit: 1.5 }), RangeError);
  await assert.rejects(() => getRecentReadings(spy.collection, 'pump-01', 'pressure', 5, { limit: MAX_LIMIT + 1 }), RangeError);
  // now: a real date
  await assert.rejects(() => getRecentReadings(spy.collection, 'pump-01', 'pressure', 5, { now: 'noon' }), TypeError);

  assert.equal(spy.finds, 0);
});

test('a query operator smuggled in as a device or sensor is refused, not run', async () => {
  const spy = spyCollection(await seededCollection());
  await assert.rejects(() => getRecentReadings(spy.collection, { $ne: null }, 'pressure', 5), TypeError);
  await assert.rejects(() => getRecentReadings(spy.collection, 'pump-01', { $gt: '' }, 5), TypeError);
  await assert.rejects(() => getRecentReadings(spy.collection, ['pump-01'], 'pressure', 5), TypeError);
  assert.equal(spy.finds, 0);
});

test('surrounding spaces in sensorType are ignored, as they are when writing readings', async () => {
  const col = await seededCollection();
  const rows = await getRecentReadings(col, 'pump-01', '  pressure ', 5, { now: NOW });
  assert.deepEqual(rows.map((r) => r.value), [5, 2, 3, 4]);
});

// ---------------------------------------------------------------- targets

test('a function that returns the collection is accepted', async () => {
  const col = await seededCollection();
  const rows = await getRecentReadings(() => col, 'pump-01', 'pressure', 5, { now: NOW });
  assert.equal(rows.length, 4);
});

test('a database connection in fallback mode is queried through its collection', async () => {
  const db = new DatabaseConnection({
    connectFn: async () => {
      throw new Error('simulated connect failure');
    },
    maxRetries: 0,
    logger: quiet
  });
  try {
    await db.connect();
    assert.equal(db.mode, 'memory');
    await db.collection(COLLECTION_NAME).insertMany([reading('pump-01', 'pressure', 30, 12, 'bar')]);
    const rows = await getRecentReadings(db, 'pump-01', 'pressure', 5, { now: NOW });
    assert.deepEqual(rows.map((r) => r.value), [12]);
  } finally {
    await db.close();
  }
});

test('a connection that is reconnecting is refused rather than answered from its temporary copy', async () => {
  let asked = 0;
  const reconnecting = {
    mode: 'reconnecting',
    collection: () => {
      asked++;
      return new InMemoryStore().collection(COLLECTION_NAME);
    }
  };
  await assert.rejects(() => getRecentReadings(reconnecting, 'pump-01', 'pressure', 5, { now: NOW }), /reconnecting/);
  assert.equal(asked, 0);
});

test('a missing or unusable target is rejected', async () => {
  await assert.rejects(() => getRecentReadings(null, 'pump-01', 'pressure'), TypeError);
  await assert.rejects(() => getRecentReadings({}, 'pump-01', 'pressure'), TypeError);
  await assert.rejects(() => getRecentReadings(42, 'pump-01', 'pressure'), TypeError);
  await assert.rejects(() => getRecentReadings(() => ({}), 'pump-01', 'pressure'), TypeError);
});

// ---------------------------------------------------------------- bound service

test('createQueryService binds the target and gives the sheet signature, with five minutes by default', async () => {
  const service = createQueryService(await seededCollection());
  assert.equal(typeof service.getRecentReadings, 'function');
  const rows = await service.getRecentReadings('pump-01', 'pressure', undefined, { now: NOW });
  assert.deepEqual(rows.map((r) => r.value), [5, 2, 3, 4]);
  const tenMinutes = await service.getRecentReadings('pump-01', 'pressure', 10, { now: NOW });
  assert.equal(tenMinutes.length, 5);
  await assert.rejects(() => service.getRecentReadings('bad device', 'pressure'), TypeError);
});

test('createQueryService refuses a missing target up front', () => {
  assert.throws(() => createQueryService(null), TypeError);
  assert.throws(() => createQueryService(), TypeError);
});

// ---------------------------------------------------------------- real mongod

/** Names of the index scans in a winning plan, found anywhere in the plan tree. */
function indexScanNames(node, out = []) {
  if (Array.isArray(node)) {
    node.forEach((child) => indexScanNames(child, out));
  } else if (node && typeof node === 'object') {
    if (node.stage === 'IXSCAN' && node.indexName) out.push(node.indexName);
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') indexScanNames(value, out);
    }
  }
  return out;
}

test('real mongod: queries return the right readings across many buckets, and the device index serves them', async (t) => {
  const started = await startRealMongo();
  if (started.skip) return t.skip(started.skip);
  const { server } = started;
  const conn = mongoose.createConnection(server.getUri('nexusflow_query_test'));
  try {
    await conn.asPromise();
    await getTelemetryPointModel(conn).createCollection();
    const col = conn.db.collection(COLLECTION_NAME);
    await ensureTimeSeriesIndexes(col);

    // 30 minutes of 1 Hz pump-01 pressure readings (value = seconds before NOW), plus other series.
    const docs = [];
    for (let s = 0; s < 1800; s++) docs.push(reading('pump-01', 'pressure', s, s, 'bar'));
    for (let s = 0; s < 600; s++) docs.push(reading('pump-02', 'pressure', s, 1000 + s, 'bar'));
    for (let s = 0; s < 300; s++) docs.push(reading('pump-01', 'temperature', s, 50 + s, 'C'));
    await col.bulkWrite(docs.map((document) => ({ insertOne: { document } })), { ordered: false });

    const window = await getRecentReadings(col, 'pump-01', 'pressure', 5, { now: NOW });
    assert.equal(window.length, 301); // 0 s to 300 s before NOW, both ends included
    assert.equal(window[0].value, 300);
    assert.equal(window[300].value, 0);
    assert.ok(window.every((r, i) => i === 0 || window[i - 1].timestamp < r.timestamp), 'oldest first');
    assert.ok(window.every((r) => r.unit === 'bar'));

    const newest = await getRecentReadings(col, 'pump-01', 'pressure', 30, { now: NOW, limit: 100 });
    assert.deepEqual(newest.map((r) => r.value), Array.from({ length: 100 }, (_, i) => 99 - i));

    const plan = await col
      .find({ 'metadata.deviceId': 'pump-01', 'metadata.sensorType': 'pressure', timestamp: { $gte: at(300) } })
      .sort({ timestamp: -1 })
      .limit(DEFAULT_LIMIT)
      .explain('queryPlanner');
    const winning = plan.stages ? plan.stages[0].$cursor.queryPlanner.winningPlan : plan.queryPlanner.winningPlan;
    assert.deepEqual(indexScanNames(winning), [DEVICE_INDEX]);
  } finally {
    await conn.close();
    await server.stop();
  }
});
