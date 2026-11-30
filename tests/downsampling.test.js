'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  DEFAULT_INTERVAL,
  DEFAULT_WINDOW_MINUTES,
  MAX_WINDOW_MINUTES,
  DEFAULT_BUCKETS,
  MAX_BUCKETS,
  buildCandlePipeline,
  buildValueBandPipeline,
  getCandles,
  getValueBands,
  createDownsampler
} = require('../src/database/aggregations/downsampling');
const { COLLECTION_NAME, getTelemetryPointModel, buildTelemetryDocument } = require('../src/database/models/TelemetryPoint');
const { ensureTimeSeriesIndexes } = require('../src/database/indexes/timeSeriesIndexes');
const { DatabaseConnection } = require('../src/database/dbConnection');
const { InMemoryStore } = require('../src/database/inMemoryMock');
const { startRealMongo } = require('./helpers.realMongo');

const NOW = new Date('2026-11-23T12:00:00.000Z');
const quiet = { info() {}, warn() {}, error() {}, log() {} };

const reading = (deviceId, sensorType, timestamp, value, unit) =>
  buildTelemetryDocument({
    timestamp,
    metadata: { deviceId, sensorType },
    value,
    ...(unit === undefined ? {} : { unit })
  });

/**
 * Fixture for the minute and hour candle checks.
 * pump-01 pressure: one reading every second from 11:55:00 to 12:00:00 (301 readings),
 * value = seconds since 11:55:00, so 0 to 300. Distractors that must never show up:
 * a pump-02 pressure reading at 11:57:00 and a pump-01 temperature reading at 11:58:00.
 */
function minuteFixtureDocs() {
  const start = Date.parse('2026-11-23T11:55:00.000Z');
  const docs = [];
  for (let s = 0; s <= 300; s++) docs.push(reading('pump-01', 'pressure', new Date(start + s * 1000), s, 'bar'));
  docs.push(reading('pump-02', 'pressure', new Date('2026-11-23T11:57:00.000Z'), 999, 'bar'));
  docs.push(reading('pump-01', 'temperature', new Date('2026-11-23T11:58:00.000Z'), 70, 'C'));
  return docs;
}

/** The expected 1-minute candles for the 5-minute window ending at NOW (the sheet's rolling window). */
function expectedMinuteCandles() {
  const candles = [0, 1, 2, 3, 4].map((k) => ({
    bucketStart: new Date(Date.UTC(2026, 10, 23, 11, 55 + k)),
    open: 60 * k,
    high: 60 * k + 59,
    low: 60 * k,
    close: 60 * k + 59,
    avg: 60 * k + 29.5,
    count: 60,
    unit: 'bar'
  }));
  candles.push({ bucketStart: new Date('2026-11-23T12:00:00.000Z'), open: 300, high: 300, low: 300, close: 300, avg: 300, count: 1, unit: 'bar' });
  return candles;
}

function memoryCollection(docs) {
  const col = new InMemoryStore().collection(COLLECTION_NAME);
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

// ---------------------------------------------------------------- defaults

test('defaults follow the design: 1-minute candles over an hour, 1-hour candles over a day, 30-day cap', () => {
  assert.equal(DEFAULT_INTERVAL, 'minute');
  assert.deepEqual(DEFAULT_WINDOW_MINUTES, { minute: 60, hour: 1440 });
  assert.equal(MAX_WINDOW_MINUTES, 43200);
  assert.equal(DEFAULT_BUCKETS, 10);
  assert.equal(MAX_BUCKETS, 100);
});

// ---------------------------------------------------------------- pipeline shape (pure)

test('the candle pipeline filters first, groups by $dateTrunc in UTC, and keeps open, high, low, close, avg and count', () => {
  const pipeline = buildCandlePipeline('pump-01', 'pressure', { interval: 'hour', minutes: 90, now: NOW });
  assert.deepEqual(pipeline[0], {
    $match: {
      'metadata.deviceId': 'pump-01',
      'metadata.sensorType': 'pressure',
      timestamp: { $gte: new Date('2026-11-23T10:30:00.000Z'), $lte: NOW }
    }
  });
  const sortIndex = pipeline.findIndex((s) => s.$sort && s.$sort.timestamp === 1);
  const groupIndex = pipeline.findIndex((s) => s.$group);
  assert.ok(sortIndex >= 0 && sortIndex < groupIndex, 'readings are sorted in time before $first and $last');
  assert.deepEqual(pipeline[groupIndex].$group._id, {
    $dateTrunc: { date: '$timestamp', unit: 'hour', binSize: 1, timezone: 'UTC' }
  });
  assert.deepEqual(Object.keys(pipeline[groupIndex].$group).sort(), ['_id', 'avg', 'close', 'count', 'high', 'low', 'open', 'unit']);
  assert.ok(pipeline.every((stage) => !stage.$bucketAuto), 'candles do not use $bucketAuto');
});

test('the minute candle pipeline uses the minute unit by default', () => {
  const pipeline = buildCandlePipeline('pump-01', 'pressure', { now: NOW });
  const group = pipeline.find((s) => s.$group).$group;
  assert.equal(group._id.$dateTrunc.unit, 'minute');
  assert.equal(pipeline[0].$match.timestamp.$gte.getTime(), NOW.getTime() - 60 * 60000);
});

test('the value-band pipeline uses $bucketAuto over the values with the requested bucket count', () => {
  const pipeline = buildValueBandPipeline('pump-01', 'pressure', { buckets: 4, minutes: 5, now: NOW });
  assert.equal(pipeline[0].$match['metadata.deviceId'], 'pump-01');
  assert.deepEqual(pipeline[1], { $bucketAuto: { groupBy: '$value', buckets: 4, output: { count: { $sum: 1 } } } });
  assert.ok(pipeline.every((stage) => !stage.$dateTrunc));
});

// ---------------------------------------------------------------- bad input

test('bad input is refused before any database call is made', async () => {
  const spy = spyCollection(await memoryCollection(minuteFixtureDocs()));
  const refuses = (promise, ErrorType) => assert.rejects(promise, ErrorType);

  await refuses(getCandles(spy.collection, 'bad device', 'pressure', { now: NOW }), TypeError);
  await refuses(getCandles(spy.collection, { $ne: null }, 'pressure', { now: NOW }), TypeError);
  await refuses(getCandles(spy.collection, 'pump-01', '', { now: NOW }), TypeError);
  await refuses(getCandles(spy.collection, 'pump-01', 'pressure', { interval: 'day', now: NOW }), RangeError);
  await refuses(getCandles(spy.collection, 'pump-01', 'pressure', { minutes: 0, now: NOW }), RangeError);
  await refuses(getCandles(spy.collection, 'pump-01', 'pressure', { minutes: '5', now: NOW }), RangeError);
  await refuses(getCandles(spy.collection, 'pump-01', 'pressure', { minutes: MAX_WINDOW_MINUTES + 1, now: NOW }), RangeError);
  await refuses(getCandles(spy.collection, 'pump-01', 'pressure', { now: 'noon' }), TypeError);
  await refuses(getValueBands(spy.collection, 'pump-01', 'pressure', { buckets: 0, now: NOW }), RangeError);
  await refuses(getValueBands(spy.collection, 'pump-01', 'pressure', { buckets: MAX_BUCKETS + 1, now: NOW }), RangeError);
  await refuses(getValueBands(spy.collection, 'pump-01', 'pressure', { buckets: 2.5, now: NOW }), RangeError);
  assert.throws(() => buildCandlePipeline('pump-01', 'pressure', { interval: 'week' }), RangeError);
  assert.throws(() => buildValueBandPipeline('bad device', 'pressure'), TypeError);

  assert.equal(spy.finds, 0);
  assert.equal(spy.aggregates, 0);
});

// ---------------------------------------------------------------- candles (offline)

test('1-minute candles over the last five minutes: open, high, low, close, avg and count per minute', async () => {
  const col = await memoryCollection(minuteFixtureDocs());
  const candles = await getCandles(col, 'pump-01', 'pressure', { minutes: 5, now: NOW });
  assert.deepEqual(candles, expectedMinuteCandles());
});

test('the default interval is 1-minute candles, over the default 60-minute window', async () => {
  const col = await memoryCollection(minuteFixtureDocs());
  const candles = await getCandles(col, 'pump-01', 'pressure', { now: NOW });
  assert.deepEqual(candles, expectedMinuteCandles());
});

test('1-hour candles group by hour (UTC) and keep only readings in the window', async () => {
  const docs = [
    reading('pump-01', 'pressure', new Date('2026-11-23T10:29:59.000Z'), 99, 'bar'), // before the window: left out
    reading('pump-01', 'pressure', new Date('2026-11-23T10:45:00.000Z'), 10, 'bar'),
    reading('pump-01', 'pressure', new Date('2026-11-23T10:59:59.000Z'), 1, 'bar'),
    reading('pump-01', 'pressure', new Date('2026-11-23T11:00:00.000Z'), 2, 'bar'),
    reading('pump-01', 'pressure', new Date('2026-11-23T11:00:01.000Z'), 3, 'bar')
  ];
  const col = await memoryCollection(docs);
  const candles = await getCandles(col, 'pump-01', 'pressure', { interval: 'hour', minutes: 90, now: NOW });
  assert.deepEqual(candles, [
    { bucketStart: new Date('2026-11-23T10:00:00.000Z'), open: 10, high: 10, low: 1, close: 1, avg: 5.5, count: 2, unit: 'bar' },
    { bucketStart: new Date('2026-11-23T11:00:00.000Z'), open: 2, high: 3, low: 2, close: 3, avg: 2.5, count: 2, unit: 'bar' }
  ]);
});

test('a candle with no unit gives unit null, and a device with no readings gives an empty list', async () => {
  const col = await memoryCollection([reading('pump-01', 'pressure', new Date('2026-11-23T11:59:30.000Z'), 4)]);
  assert.deepEqual(await getCandles(col, 'pump-01', 'pressure', { minutes: 5, now: NOW }), [
    { bucketStart: new Date('2026-11-23T11:59:00.000Z'), open: 4, high: 4, low: 4, close: 4, avg: 4, count: 1, unit: null }
  ]);
  assert.deepEqual(await getCandles(col, 'pump-09', 'pressure', { minutes: 5, now: NOW }), []);
});

test('a database connection in fallback mode gives the same candles', async () => {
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
    await db.collection(COLLECTION_NAME).insertMany(minuteFixtureDocs());
    assert.deepEqual(await getCandles(db, 'pump-01', 'pressure', { minutes: 5, now: NOW }), expectedMinuteCandles());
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
  await assert.rejects(() => getCandles(reconnecting, 'pump-01', 'pressure', { now: NOW }), /reconnecting/);
  assert.equal(asked, 0);
});

// ---------------------------------------------------------------- value bands (needs MongoDB)

test('value bands refuse the in-memory store, because $bucketAuto needs MongoDB', async () => {
  const col = await memoryCollection(minuteFixtureDocs());
  await assert.rejects(() => getValueBands(col, 'pump-01', 'pressure', { minutes: 5, now: NOW }), /MongoDB/);
});

// ---------------------------------------------------------------- bound service

test('createDownsampler binds the target and gives the same results', async () => {
  const service = createDownsampler(await memoryCollection(minuteFixtureDocs()));
  assert.deepEqual(await service.getCandles('pump-01', 'pressure', { minutes: 5, now: NOW }), expectedMinuteCandles());
  await assert.rejects(() => service.getCandles('bad device', 'pressure'), TypeError);
  await assert.rejects(() => service.getValueBands('pump-01', 'pressure', { now: NOW }), /MongoDB/);
  assert.throws(() => createDownsampler(null), TypeError);
  assert.throws(() => createDownsampler(), TypeError);
});

// ---------------------------------------------------------------- real mongod

test('real mongod: the $dateTrunc pipeline gives the same candles as the offline path, and $bucketAuto bands cover every reading', async (t) => {
  const started = await startRealMongo();
  if (started.skip) return t.skip(started.skip);
  const { server } = started;
  const conn = mongoose.createConnection(server.getUri('nexusflow_downsampling_test'));
  try {
    await conn.asPromise();
    await getTelemetryPointModel(conn).createCollection();
    const col = conn.db.collection(COLLECTION_NAME);
    await ensureTimeSeriesIndexes(col);
    await col.bulkWrite(minuteFixtureDocs().map((document) => ({ insertOne: { document } })), { ordered: false });

    // A spy counts aggregate calls, so the pipeline (not the offline path) is what ran.
    let aggregates = 0;
    const spied = {
      find: (filter) => col.find(filter),
      aggregate: (pipeline, options) => {
        aggregates++;
        return col.aggregate(pipeline, options);
      }
    };

    const minute = await getCandles(spied, 'pump-01', 'pressure', { minutes: 5, now: NOW });
    assert.equal(aggregates, 1);
    assert.deepEqual(minute, expectedMinuteCandles());

    const memoryHour = await getCandles(await memoryCollection(minuteFixtureDocs()), 'pump-01', 'pressure', { interval: 'hour', minutes: 5, now: NOW });
    const mongoHour = await getCandles(col, 'pump-01', 'pressure', { interval: 'hour', minutes: 5, now: NOW });
    assert.deepEqual(mongoHour, memoryHour);
    assert.deepEqual(mongoHour, [
      { bucketStart: new Date('2026-11-23T11:00:00.000Z'), open: 0, high: 299, low: 0, close: 299, avg: 149.5, count: 300, unit: 'bar' },
      { bucketStart: new Date('2026-11-23T12:00:00.000Z'), open: 300, high: 300, low: 300, close: 300, avg: 300, count: 1, unit: 'bar' }
    ]);

    // Values 0 to 300 split into three equal-count bands. Each band's upper edge is exclusive
    // (the last band includes 300), so every reading lands in exactly one band.
    const bands = await getValueBands(col, 'pump-01', 'pressure', { buckets: 3, minutes: 5, now: NOW });
    assert.deepEqual(bands, [
      { from: 0, to: 100, count: 100 },
      { from: 100, to: 200, count: 100 },
      { from: 200, to: 300, count: 101 }
    ]);
    assert.equal(bands.reduce((sum, b) => sum + b.count, 0), 301, 'every reading in the window is in a band');
  } finally {
    await conn.close();
    await server.stop();
  }
});
