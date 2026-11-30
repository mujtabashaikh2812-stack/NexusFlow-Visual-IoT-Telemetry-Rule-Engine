'use strict';

/**
 * Rolling downsampling of raw 1-second telemetry (Day 14).
 *
 *   getCandles(target, deviceId, sensorType, { interval = 'minute', minutes, now })
 *     -> [{ bucketStart, open, high, low, close, avg, count, unit }], oldest first
 *
 *   getValueBands(target, deviceId, sensorType, { buckets = 10, minutes, now })
 *     -> [{ from, to, count }], lowest value first
 *
 *  - The window is the last `minutes` minutes up to `now` (default: the current
 *    time). Defaults: 60 minutes for 1-minute candles, 1440 minutes (one day)
 *    for 1-hour candles, 60 minutes for value bands. At most 43200 minutes
 *    (30 days, the default retention period in ../services/retentionPolicy.js).
 *  - Candles group the readings by $dateTrunc (UTC, binSize 1, unit 'minute' or
 *    'hour'). open is the first reading by timestamp, close the last; high, low,
 *    avg and count cover the whole candle. The first and last candle can be
 *    partial, because the window starts and ends at fixed times.
 *  - Value bands use $bucketAuto over the readings' values. $bucketAuto splits by
 *    document count, not by time, so it cannot make fixed time candles; it shows
 *    how the window's readings spread across value ranges with equal counts.
 *  - Filters pin metadata.deviceId, metadata.sensorType and the timestamp range,
 *    so they are served by the compound index in ../indexes/timeSeriesIndexes.js.
 *    Input is checked with the same rules as the query service (Day 13).
 *
 * Offline: the in-memory store has no aggregation, so getCandles() groups the
 * same readings in JavaScript when the target has no aggregate() method. The
 * results are the same as the pipeline's. getValueBands() needs a real MongoDB
 * and refuses to run on the in-memory store.
 *
 * The pipeline builders are pure. Loading this file never touches the network
 * and never starts a timer.
 */

const {
  resolveCollection,
  checkDeviceId,
  checkSensorType,
  checkNow
} = require('../services/queryService');

const INTERVAL_MS = Object.freeze({ minute: 60000, hour: 3600000 });
const DEFAULT_INTERVAL = 'minute';
const DEFAULT_WINDOW_MINUTES = Object.freeze({ minute: 60, hour: 1440 });
const MAX_WINDOW_MINUTES = 43200; // 30 days: the retention period of the time-series data
const DEFAULT_BUCKETS = 10;
const MAX_BUCKETS = 100;
const MS_PER_MINUTE = 60000;

function checkInterval(interval) {
  if (!Object.prototype.hasOwnProperty.call(INTERVAL_MS, interval)) {
    throw new RangeError(`interval must be 'minute' or 'hour' (got ${String(interval)})`);
  }
  return interval;
}

function checkWindowMinutes(minutes, interval) {
  if (minutes === undefined) return DEFAULT_WINDOW_MINUTES[interval];
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_WINDOW_MINUTES) {
    throw new RangeError(`minutes must be a number above 0 and at most ${MAX_WINDOW_MINUTES} (got ${String(minutes)})`);
  }
  return minutes;
}

function checkBuckets(buckets) {
  if (buckets === undefined) return DEFAULT_BUCKETS;
  if (!Number.isFinite(buckets) || buckets < 1 || Math.floor(buckets) !== buckets || buckets > MAX_BUCKETS) {
    throw new RangeError(`buckets must be a whole number from 1 to ${MAX_BUCKETS} (got ${String(buckets)})`);
  }
  return buckets;
}

/** Validates the request and fixes the window. Pure apart from reading the clock when no `now` is given. */
function windowFor(deviceId, sensorType, options) {
  const opts = options || {};
  const device = checkDeviceId(deviceId);
  const sensor = checkSensorType(sensorType);
  const interval = opts.interval === undefined ? DEFAULT_INTERVAL : checkInterval(opts.interval);
  const span = checkWindowMinutes(opts.minutes, interval);
  const end = opts.now === undefined ? new Date() : checkNow(opts.now);
  const since = new Date(end.getTime() - span * MS_PER_MINUTE);
  return { device, sensor, interval, span, end, since };
}

function windowMatch(w) {
  return {
    'metadata.deviceId': w.device,
    'metadata.sensorType': w.sensor,
    timestamp: { $gte: w.since, $lte: w.end }
  };
}

function candlePipeline(w) {
  return [
    { $match: windowMatch(w) },
    { $sort: { timestamp: 1 } }, // $first and $last need the readings in time order
    {
      $group: {
        _id: { $dateTrunc: { date: '$timestamp', unit: w.interval, binSize: 1, timezone: 'UTC' } },
        open: { $first: '$value' },
        high: { $max: '$value' },
        low: { $min: '$value' },
        close: { $last: '$value' },
        avg: { $avg: '$value' },
        count: { $sum: 1 },
        unit: { $first: '$unit' }
      }
    },
    { $sort: { _id: 1 } },
    { $project: { _id: 0, bucketStart: '$_id', open: 1, high: 1, low: 1, close: 1, avg: 1, count: 1, unit: 1 } }
  ];
}

function bandPipeline(w, buckets) {
  return [
    { $match: windowMatch(w) },
    { $bucketAuto: { groupBy: '$value', buckets, output: { count: { $sum: 1 } } } },
    { $project: { _id: 0, from: '$_id.min', to: '$_id.max', count: 1 } }
  ];
}

/** The candle aggregation pipeline (MongoDB 5.0+ for $dateTrunc). Pure: returns the stages only. */
function buildCandlePipeline(deviceId, sensorType, options = {}) {
  return candlePipeline(windowFor(deviceId, sensorType, options));
}

/** The value-band aggregation pipeline using $bucketAuto. Pure: returns the stages only. */
function buildValueBandPipeline(deviceId, sensorType, options = {}) {
  const w = windowFor(deviceId, sensorType, { minutes: options.minutes, now: options.now });
  return bandPipeline(w, checkBuckets(options.buckets));
}

/**
 * Groups readings (already sorted oldest first) into candles in JavaScript.
 * Mirrors candlePipeline() for stores without aggregation.
 */
function groupCandles(docs, interval) {
  const unitMs = INTERVAL_MS[interval];
  const candles = new Map();
  for (const doc of docs) {
    const t = doc.timestamp.getTime();
    const start = Math.floor(t / unitMs) * unitMs;
    let c = candles.get(start);
    if (!c) {
      c = { open: doc.value, high: doc.value, low: doc.value, close: doc.value, sum: 0, count: 0, unit: doc.unit === undefined ? null : doc.unit, start };
      candles.set(start, c);
    }
    c.high = Math.max(c.high, doc.value);
    c.low = Math.min(c.low, doc.value);
    c.close = doc.value;
    c.sum += doc.value;
    c.count += 1;
  }
  return Array.from(candles.values())
    .sort((a, b) => a.start - b.start)
    .map((c) => ({
      bucketStart: new Date(c.start),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      avg: c.sum / c.count,
      count: c.count,
      unit: c.unit
    }));
}

/**
 * Candles for one device and sensor type over the rolling window, oldest first.
 * Rejects with TypeError or RangeError for bad input, before any database call.
 */
async function getCandles(target, deviceId, sensorType, options = {}) {
  const w = windowFor(deviceId, sensorType, options);
  const collection = resolveCollection(target);
  if (typeof collection.aggregate === 'function') {
    return collection.aggregate(candlePipeline(w), { allowDiskUse: true }).toArray();
  }
  const docs = await collection.find(windowMatch(w)).sort({ timestamp: 1 }).toArray();
  return groupCandles(docs, w.interval);
}

/**
 * Equal-count value bands for one device and sensor type over the rolling window.
 * Needs a real MongoDB collection ($bucketAuto is not in the in-memory store).
 */
async function getValueBands(target, deviceId, sensorType, options = {}) {
  const opts = options || {};
  const w = windowFor(deviceId, sensorType, { minutes: opts.minutes, now: opts.now });
  const buckets = checkBuckets(opts.buckets);
  const collection = resolveCollection(target);
  if (typeof collection.aggregate !== 'function') {
    throw new Error('value bands need a MongoDB collection; the in-memory store cannot run $bucketAuto');
  }
  return collection.aggregate(bandPipeline(w, buckets), { allowDiskUse: true }).toArray();
}

/** Binds a collection or connection once. Returns { getCandles, getValueBands } with the same arguments. */
function createDownsampler(target) {
  if (!target) throw new TypeError('downsampling needs a collection or a database connection');
  return {
    getCandles: (deviceId, sensorType, options) => getCandles(target, deviceId, sensorType, options),
    getValueBands: (deviceId, sensorType, options) => getValueBands(target, deviceId, sensorType, options)
  };
}

module.exports = {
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
};
