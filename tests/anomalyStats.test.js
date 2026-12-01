'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  DEFAULT_DAYS,
  MAX_DAYS,
  DEFAULT_PEAK_SENSOR_TYPE,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  buildBreachPipeline,
  buildPeakPipeline,
  buildVolatilityPipeline,
  getDailyBreaches,
  getPeakTemperatures,
  getMostVolatileDevices,
  createAnomalyStats
} = require('../src/database/aggregations/anomalyStats');
const { COLLECTION_NAME: TELEMETRY, getTelemetryPointModel, buildTelemetryDocument } = require('../src/database/models/TelemetryPoint');
const { COLLECTION_NAME: AUDIT, buildRuleAuditLog } = require('../src/database/models/RuleAuditLog');
const { ensureTimeSeriesIndexes } = require('../src/database/indexes/timeSeriesIndexes');
const { DatabaseConnection } = require('../src/database/dbConnection');
const { InMemoryStore } = require('../src/database/inMemoryMock');
const { startRealMongo } = require('./helpers.realMongo');

// Window of 2 days ending at NOW: from 2026-11-21T12:00:00Z to NOW.
const NOW = new Date('2026-11-23T12:00:00.000Z');
const DAYS = 2;
const quiet = { info() {}, warn() {}, error() {}, log() {} };

const at = (iso) => new Date(iso);
const reading = (deviceId, sensorType, timestamp, value, unit = 'C') =>
  buildTelemetryDocument({ timestamp, metadata: { deviceId, sensorType }, value, unit });
const trigger = (deviceId, timestamp, ruleId = 'rule-overheat') =>
  buildRuleAuditLog({ ruleId, deviceId, triggerValue: 91, threshold: 80, latencyMs: 12, timestamp });

/**
 * Telemetry fixture. Everything is inside the window except pump-01's 10:00 reading on
 * 2026-11-21, which is before it and must never count.
 *   pump-01 temperature : 70, 85, 85 (11-21 14:00, 14:30, 14:45), 60 (11-22), 90 (11-23)
 *   pump-02 temperature : 30 (11-21 16:00), 40 (11-23 10:00)
 *   pump-03 temperature : 0 and 10 (11-23 10:05, 10:06)
 *   pump-01 pressure    : one reading, 999 (11-23 11:30), so a pressure filter must drop it
 *   pump-03 pressure    : 0 and 2
 *   pump-04 pressure    : 0, 4, 0, 4
 *   pump-05 pressure    : 1, 1, 1
 *   pump-06 pressure    : one reading, 500 (too few to rank for volatility)
 */
function telemetryDocs() {
  return [
    reading('pump-01', 'temperature', at('2026-11-21T10:00:00.000Z'), 50),
    reading('pump-01', 'temperature', at('2026-11-21T14:00:00.000Z'), 70),
    reading('pump-01', 'temperature', at('2026-11-21T14:30:00.000Z'), 85),
    reading('pump-01', 'temperature', at('2026-11-21T14:45:00.000Z'), 85),
    reading('pump-01', 'temperature', at('2026-11-22T08:00:00.000Z'), 60),
    reading('pump-01', 'temperature', at('2026-11-23T11:00:00.000Z'), 90),
    reading('pump-02', 'temperature', at('2026-11-21T16:00:00.000Z'), 30),
    reading('pump-02', 'temperature', at('2026-11-23T10:00:00.000Z'), 40),
    reading('pump-03', 'temperature', at('2026-11-23T10:05:00.000Z'), 0),
    reading('pump-03', 'temperature', at('2026-11-23T10:06:00.000Z'), 10),
    reading('pump-01', 'pressure', at('2026-11-23T11:30:00.000Z'), 999, 'bar'),
    reading('pump-03', 'pressure', at('2026-11-23T10:10:00.000Z'), 0, 'bar'),
    reading('pump-03', 'pressure', at('2026-11-23T10:20:00.000Z'), 2, 'bar'),
    reading('pump-04', 'pressure', at('2026-11-23T10:30:00.000Z'), 0, 'bar'),
    reading('pump-04', 'pressure', at('2026-11-23T10:31:00.000Z'), 4, 'bar'),
    reading('pump-04', 'pressure', at('2026-11-23T10:32:00.000Z'), 0, 'bar'),
    reading('pump-04', 'pressure', at('2026-11-23T10:33:00.000Z'), 4, 'bar'),
    reading('pump-05', 'pressure', at('2026-11-23T10:40:00.000Z'), 1, 'bar'),
    reading('pump-05', 'pressure', at('2026-11-23T10:41:00.000Z'), 1, 'bar'),
    reading('pump-05', 'pressure', at('2026-11-23T10:42:00.000Z'), 1, 'bar'),
    reading('pump-06', 'pressure', at('2026-11-23T10:50:00.000Z'), 500, 'bar')
  ];
}

/**
 * Rule audit fixture. One trigger before the window (must not count).
 *   2026-11-21: pump-01 twice, pump-02 once -> 3 breaches, 2 devices
 *   2026-11-23: pump-02 twice -> 2 breaches, 1 device
 */
function auditDocs() {
  return [
    trigger('pump-01', at('2026-11-20T23:00:00.000Z')),
    trigger('pump-01', at('2026-11-21T13:00:00.000Z')),
    trigger('pump-02', at('2026-11-21T15:00:00.000Z')),
    trigger('pump-01', at('2026-11-21T15:30:00.000Z')),
    trigger('pump-02', at('2026-11-23T09:00:00.000Z')),
    trigger('pump-02', at('2026-11-23T11:59:59.000Z'))
  ];
}

const EXPECTED_BREACHES = [
  { day: '2026-11-21', breaches: 3, devices: 2 },
  { day: '2026-11-23', breaches: 2, devices: 1 }
];

const EXPECTED_PEAKS = [
  { day: '2026-11-21', deviceId: 'pump-01', peak: 85, peakAt: at('2026-11-21T14:30:00.000Z'), readings: 3 },
  { day: '2026-11-21', deviceId: 'pump-02', peak: 30, peakAt: at('2026-11-21T16:00:00.000Z'), readings: 1 },
  { day: '2026-11-22', deviceId: 'pump-01', peak: 60, peakAt: at('2026-11-22T08:00:00.000Z'), readings: 1 },
  { day: '2026-11-23', deviceId: 'pump-01', peak: 90, peakAt: at('2026-11-23T11:00:00.000Z'), readings: 1 },
  { day: '2026-11-23', deviceId: 'pump-02', peak: 40, peakAt: at('2026-11-23T10:00:00.000Z'), readings: 1 },
  { day: '2026-11-23', deviceId: 'pump-03', peak: 10, peakAt: at('2026-11-23T10:06:00.000Z'), readings: 2 }
];

// Population standard deviation of 70, 85, 85, 60, 90: mean 78, squared deviations sum 630, /5 = 126.
const PUMP01_TEMP_SD = Math.sqrt(126);

const EXPECTED_VOLATILE_ALL = [
  { deviceId: 'pump-01', sensorType: 'temperature', stdDev: PUMP01_TEMP_SD, min: 60, max: 90, readings: 5 },
  { deviceId: 'pump-02', sensorType: 'temperature', stdDev: 5, min: 30, max: 40, readings: 2 },
  { deviceId: 'pump-03', sensorType: 'temperature', stdDev: 5, min: 0, max: 10, readings: 2 },
  { deviceId: 'pump-04', sensorType: 'pressure', stdDev: 2, min: 0, max: 4, readings: 4 },
  { deviceId: 'pump-03', sensorType: 'pressure', stdDev: 1, min: 0, max: 2, readings: 2 }
];

function memoryCollection(docs, name = TELEMETRY) {
  const col = new InMemoryStore().collection(name);
  return col.insertMany(docs).then(() => col);
}

/** Wraps a collection and counts calls, to prove a bad request never reaches the database. */
function spyCollection(col) {
  const spy = { finds: 0, aggregates: 0 };
  spy.collection = {
    find: (filter) => {
      spy.finds++;
      return col.find(filter);
    },
    aggregate: (pipeline, options) => {
      spy.aggregates++;
      return col.aggregate(pipeline, options);
    }
  };
  return spy;
}

/** Compares a list of rows to expected rows, with stdDev checked to a tiny tolerance. */
function assertVolatile(actual, expected) {
  assert.equal(actual.length, expected.length);
  actual.forEach((row, i) => {
    assert.ok(Math.abs(row.stdDev - expected[i].stdDev) < 1e-9, `stdDev of row ${i}: ${row.stdDev} vs ${expected[i].stdDev}`);
    assert.deepEqual({ ...row, stdDev: 0 }, { ...expected[i], stdDev: 0 });
  });
}

// ---------------------------------------------------------------- defaults

test('defaults: 7 days of history, temperature peaks, top 5 volatile series, 30-day cap', () => {
  assert.equal(DEFAULT_DAYS, 7);
  assert.equal(MAX_DAYS, 30);
  assert.equal(DEFAULT_PEAK_SENSOR_TYPE, 'temperature');
  assert.equal(DEFAULT_LIMIT, 5);
  assert.equal(MAX_LIMIT, 100);
});

// ---------------------------------------------------------------- pipeline shape (pure)

test('the breach pipeline reads the audit log window, groups by UTC day and counts distinct devices', () => {
  const pipeline = buildBreachPipeline({ days: DAYS, now: NOW, deviceId: 'pump-02' });
  assert.deepEqual(pipeline[0], {
    $match: { timestamp: { $gte: at('2026-11-21T12:00:00.000Z'), $lte: NOW }, deviceId: 'pump-02' }
  });
  const group = pipeline.find((s) => s.$group).$group;
  assert.deepEqual(group._id, { $dateToString: { format: '%Y-%m-%d', date: '$timestamp', timezone: 'UTC' } });
  assert.deepEqual(group.devices, { $addToSet: '$deviceId' });
  assert.ok(pipeline.every((s) => !s.$bucketAuto), 'no $bucketAuto here');
});

test('the peak pipeline sorts the highest value first before $first, and defaults to the temperature sensor', () => {
  const pipeline = buildPeakPipeline({ days: DAYS, now: NOW });
  assert.deepEqual(pipeline[0].$match, {
    timestamp: { $gte: at('2026-11-21T12:00:00.000Z'), $lte: NOW },
    'metadata.sensorType': 'temperature'
  });
  const sortIndex = pipeline.findIndex((s) => s.$sort && s.$sort.value === -1);
  const groupIndex = pipeline.findIndex((s) => s.$group);
  assert.ok(sortIndex >= 0 && sortIndex < groupIndex, 'value is sorted before the group');
  assert.deepEqual(pipeline[sortIndex].$sort, { value: -1, timestamp: 1 });
  assert.deepEqual(pipeline[groupIndex].$group.peak, { $first: '$value' });
});

test('the volatility pipeline uses $stdDevPop, drops series with fewer than 2 readings and applies the limit', () => {
  const pipeline = buildVolatilityPipeline({ days: DAYS, now: NOW, limit: 3 });
  const group = pipeline.find((s) => s.$group).$group;
  assert.deepEqual(group.stdDev, { $stdDevPop: '$value' });
  assert.deepEqual(pipeline.find((s) => s.$match && s.$match.readings), { $match: { readings: { $gte: 2 } } });
  assert.deepEqual(pipeline.find((s) => s.$limit), { $limit: 3 });
  assert.ok(pipeline[0].$match['metadata.sensorType'] === undefined, 'no sensor filter unless asked');
  assert.equal(buildVolatilityPipeline({ days: DAYS, now: NOW, sensorType: 'pressure' })[0].$match['metadata.sensorType'], 'pressure');
});

// ---------------------------------------------------------------- bad input

test('bad input is refused before any database call is made', async () => {
  const spy = spyCollection(await memoryCollection(telemetryDocs()));
  const audit = spyCollection(await memoryCollection(auditDocs(), AUDIT));

  await assert.rejects(getDailyBreaches(audit.collection, { days: 0, now: NOW }), RangeError);
  await assert.rejects(getDailyBreaches(audit.collection, { days: MAX_DAYS + 1, now: NOW }), RangeError);
  await assert.rejects(getDailyBreaches(audit.collection, { days: 1.5, now: NOW }), RangeError);
  await assert.rejects(getDailyBreaches(audit.collection, { days: '2', now: NOW }), RangeError);
  await assert.rejects(getDailyBreaches(audit.collection, { deviceId: 'bad device', now: NOW }), TypeError);
  await assert.rejects(getDailyBreaches(audit.collection, { deviceId: { $ne: null }, now: NOW }), TypeError);
  await assert.rejects(getDailyBreaches(audit.collection, { now: 'noon' }), TypeError);

  await assert.rejects(getPeakTemperatures(spy.collection, { sensorType: '', now: NOW }), TypeError);
  await assert.rejects(getPeakTemperatures(spy.collection, { deviceId: '../etc', now: NOW }), TypeError);
  await assert.rejects(getPeakTemperatures(spy.collection, { days: 31, now: NOW }), RangeError);

  await assert.rejects(getMostVolatileDevices(spy.collection, { limit: 0, now: NOW }), RangeError);
  await assert.rejects(getMostVolatileDevices(spy.collection, { limit: MAX_LIMIT + 1, now: NOW }), RangeError);
  await assert.rejects(getMostVolatileDevices(spy.collection, { limit: 2.5, now: NOW }), RangeError);
  await assert.rejects(getMostVolatileDevices(spy.collection, { sensorType: 'x'.repeat(65), now: NOW }), TypeError);

  assert.throws(() => buildBreachPipeline({ days: 45 }), RangeError);
  assert.throws(() => buildPeakPipeline({ deviceId: 'x y' }), TypeError);
  assert.throws(() => buildVolatilityPipeline({ limit: -1 }), RangeError);
  assert.throws(() => createAnomalyStats(null), TypeError);

  assert.equal(spy.finds, 0);
  assert.equal(spy.aggregates, 0);
  assert.equal(audit.finds, 0);
  assert.equal(audit.aggregates, 0);
});

// ---------------------------------------------------------------- breaches (offline)

test('daily breaches: counts and distinct devices per UTC day, oldest first, outside-window triggers left out', async () => {
  const audit = await memoryCollection(auditDocs(), AUDIT);
  assert.deepEqual(await getDailyBreaches(audit, { days: DAYS, now: NOW }), EXPECTED_BREACHES);
});

test('daily breaches for one device only count that device', async () => {
  const audit = await memoryCollection(auditDocs(), AUDIT);
  assert.deepEqual(await getDailyBreaches(audit, { days: DAYS, now: NOW, deviceId: 'pump-01' }), [
    { day: '2026-11-21', breaches: 2, devices: 1 }
  ]);
  assert.deepEqual(await getDailyBreaches(audit, { days: DAYS, now: NOW, deviceId: 'pump-09' }), []);
});

// ---------------------------------------------------------------- peaks (offline)

test('daily peak temperature per device: highest reading, its time, and how many readings the day had', async () => {
  const col = await memoryCollection(telemetryDocs());
  assert.deepEqual(await getPeakTemperatures(col, { days: DAYS, now: NOW }), EXPECTED_PEAKS);
});

test('a tie on the peak goes to the earliest reading, and pressure readings are not temperatures', async () => {
  const col = await memoryCollection(telemetryDocs());
  const day21 = (await getPeakTemperatures(col, { days: DAYS, now: NOW })).find((r) => r.day === '2026-11-21' && r.deviceId === 'pump-01');
  assert.equal(day21.peak, 85);
  assert.equal(day21.peakAt.toISOString(), '2026-11-21T14:30:00.000Z');
  const pressure = await getPeakTemperatures(col, { days: DAYS, now: NOW, sensorType: 'pressure' });
  assert.deepEqual(pressure.map((r) => [r.day, r.deviceId, r.peak]), [
    ['2026-11-23', 'pump-01', 999],
    ['2026-11-23', 'pump-03', 2],
    ['2026-11-23', 'pump-04', 4],
    ['2026-11-23', 'pump-05', 1],
    ['2026-11-23', 'pump-06', 500]
  ]);
});

// ---------------------------------------------------------------- volatility (offline)

test('most volatile series: population standard deviation, highest first, with the default limit of 5', async () => {
  const col = await memoryCollection(telemetryDocs());
  assertVolatile(await getMostVolatileDevices(col, { days: DAYS, now: NOW }), EXPECTED_VOLATILE_ALL);
});

test('volatility with a sensor filter, a limit, and series with one reading left out', async () => {
  const col = await memoryCollection(telemetryDocs());
  assertVolatile(await getMostVolatileDevices(col, { days: DAYS, now: NOW, sensorType: 'pressure' }), [
    { deviceId: 'pump-04', sensorType: 'pressure', stdDev: 2, min: 0, max: 4, readings: 4 },
    { deviceId: 'pump-03', sensorType: 'pressure', stdDev: 1, min: 0, max: 2, readings: 2 },
    { deviceId: 'pump-05', sensorType: 'pressure', stdDev: 0, min: 1, max: 1, readings: 3 }
  ]);
  assertVolatile(await getMostVolatileDevices(col, { days: DAYS, now: NOW, limit: 2 }), EXPECTED_VOLATILE_ALL.slice(0, 2));
  const none = await getMostVolatileDevices(col, { days: DAYS, now: NOW, deviceId: 'pump-06' });
  assert.deepEqual(none, [], 'a single reading is not ranked');
});

// ---------------------------------------------------------------- connection fallback and reconnecting

test('a database connection in fallback mode gives the same results, reading the audit log from its own collection', async () => {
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
    await db.collection(TELEMETRY).insertMany(telemetryDocs());
    await db.collection(AUDIT).insertMany(auditDocs());
    const stats = createAnomalyStats(db);
    assert.deepEqual(await stats.getDailyBreaches({ days: DAYS, now: NOW }), EXPECTED_BREACHES);
    assert.deepEqual(await stats.getPeakTemperatures({ days: DAYS, now: NOW }), EXPECTED_PEAKS);
    assertVolatile(await stats.getMostVolatileDevices({ days: DAYS, now: NOW }), EXPECTED_VOLATILE_ALL);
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
      return new InMemoryStore().collection(TELEMETRY);
    }
  };
  await assert.rejects(() => getDailyBreaches(reconnecting, { now: NOW }), /reconnecting/);
  await assert.rejects(() => getPeakTemperatures(reconnecting, { now: NOW }), /reconnecting/);
  await assert.rejects(() => getMostVolatileDevices(reconnecting, { now: NOW }), /reconnecting/);
  assert.equal(asked, 0);
});

// ---------------------------------------------------------------- real mongod

test('real mongod: the aggregation pipelines give the same results as the offline path', async (t) => {
  const started = await startRealMongo();
  if (started.skip) return t.skip(started.skip);
  const { server } = started;
  const conn = mongoose.createConnection(server.getUri('nexusflow_anomaly_test'));
  try {
    await conn.asPromise();
    await getTelemetryPointModel(conn).createCollection();
    const telemetry = conn.db.collection(TELEMETRY);
    await ensureTimeSeriesIndexes(telemetry);
    await telemetry.bulkWrite(telemetryDocs().map((document) => ({ insertOne: { document } })), { ordered: false });
    const audit = conn.db.collection(AUDIT);
    await audit.insertMany(auditDocs());

    // A spy counts aggregate calls, so the pipelines (not the offline path) are what ran.
    let aggregates = 0;
    const spied = (col) => ({
      find: (filter) => col.find(filter),
      aggregate: (pipeline, options) => {
        aggregates++;
        return col.aggregate(pipeline, options);
      }
    });

    const breaches = await getDailyBreaches(spied(audit), { days: DAYS, now: NOW });
    assert.deepEqual(breaches, EXPECTED_BREACHES);
    const peaks = await getPeakTemperatures(spied(telemetry), { days: DAYS, now: NOW });
    assert.deepEqual(peaks, EXPECTED_PEAKS);
    assertVolatile(await getMostVolatileDevices(spied(telemetry), { days: DAYS, now: NOW }), EXPECTED_VOLATILE_ALL);
    assert.equal(aggregates, 3, 'all three pipelines ran on mongod');

    // Connection target: the audit log is found by its own collection name.
    const fromConn = await getDailyBreaches({ mode: 'mongodb', collection: (name) => conn.db.collection(name) }, { days: DAYS, now: NOW });
    assert.deepEqual(fromConn, EXPECTED_BREACHES);
  } finally {
    await conn.close();
    await server.stop();
  }
});
