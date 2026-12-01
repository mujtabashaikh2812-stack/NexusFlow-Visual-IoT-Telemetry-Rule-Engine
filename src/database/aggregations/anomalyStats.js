'use strict';

/**
 * Anomaly and threshold-violation counters (Day 15).
 *
 *   getDailyBreaches(target, { days = 7, deviceId, now })
 *     -> [{ day: 'YYYY-MM-DD', breaches, devices }], oldest day first
 *
 *   getPeakTemperatures(target, { days = 7, sensorType = 'temperature', deviceId, now })
 *     -> [{ day, deviceId, peak, peakAt, readings }], by day then device
 *
 *   getMostVolatileDevices(target, { days = 7, sensorType, deviceId, limit = 5, now })
 *     -> [{ deviceId, sensorType, stdDev, min, max, readings }], highest stdDev first
 *
 *  - Breaches come from the rule audit log (RuleAuditLog, Day 12): every entry is
 *    one rule trigger, so a day's breaches are the number of its entries, and
 *    devices is how many different devices triggered. For these, target must be
 *    a DatabaseConnection (its rule_audit_logs collection is used) or the rule
 *    audit collection itself.
 *  - Peaks and volatility come from the TelemetryPoint readings. For these,
 *    target is a connection or the telemetry collection.
 *  - The window is the last `days` days up to `now` (default: the current time),
 *    so the first day can be partial. Days are UTC calendar days. days is a whole
 *    number from 1 to 30 (the retention period in ../services/retentionPolicy.js).
 *  - Peak: the highest reading of a device on a day. A tie goes to the earliest
 *    reading. Volatility: the population standard deviation (MongoDB $stdDevPop)
 *    of a device's readings in the window, for each device and sensor type. A
 *    series needs at least 2 readings to be ranked.
 *  - Filters pin the metadata fields and the timestamp range, the same way as the
 *    query service (Day 13) and the downsampling pipelines (Day 14). Input is
 *    checked with the same rules, and bad input is refused before any database call.
 *
 * Offline: the in-memory store has no aggregation, so each function groups the
 * same documents in JavaScript when the target has no aggregate() method. The
 * results are the same as the pipelines'.
 *
 * The pipeline builders are pure. Loading this file never touches the network
 * and never starts a timer.
 */

const { COLLECTION_NAME: AUDIT_COLLECTION } = require('../models/RuleAuditLog');
const {
  resolveCollection,
  checkDeviceId,
  checkSensorType,
  checkNow
} = require('../services/queryService');

const MS_PER_DAY = 86400000;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 30; // the retention period of the time-series data
const DEFAULT_PEAK_SENSOR_TYPE = 'temperature';
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 100;
const MIN_READINGS_FOR_VOLATILITY = 2;
const DAY_FORMAT = '%Y-%m-%d';

function checkDays(days) {
  if (days === undefined) return DEFAULT_DAYS;
  if (typeof days !== 'number' || !Number.isFinite(days) || Math.floor(days) !== days || days < 1 || days > MAX_DAYS) {
    throw new RangeError(`days must be a whole number from 1 to ${MAX_DAYS} (got ${String(days)})`);
  }
  return days;
}

function checkLimit(limit) {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isFinite(limit) || Math.floor(limit) !== limit || limit < 1 || limit > MAX_LIMIT) {
    throw new RangeError(`limit must be a whole number from 1 to ${MAX_LIMIT} (got ${String(limit)})`);
  }
  return limit;
}

function optionalDevice(deviceId) {
  return deviceId === undefined ? null : checkDeviceId(deviceId);
}

/** Sensor filter: a default when not given (peaks), or no filter at all when `fallback` is null (volatility). */
function optionalSensor(sensorType, fallback) {
  return sensorType === undefined ? fallback : checkSensorType(sensorType);
}

/** Validates the request and fixes the window. Pure apart from reading the clock when no `now` is given. */
function windowFor(options, sensor) {
  const opts = options || {};
  const days = checkDays(opts.days);
  const end = opts.now === undefined ? new Date() : checkNow(opts.now);
  const since = new Date(end.getTime() - days * MS_PER_DAY);
  return { days, end, since, device: optionalDevice(opts.deviceId), sensor };
}

function timeRange(w) {
  return { $gte: w.since, $lte: w.end };
}

function breachMatch(w) {
  const match = { timestamp: timeRange(w) };
  if (w.device) match.deviceId = w.device;
  return match;
}

function readingMatch(w) {
  const match = { timestamp: timeRange(w) };
  if (w.sensor) match['metadata.sensorType'] = w.sensor;
  if (w.device) match['metadata.deviceId'] = w.device;
  return match;
}

const dayOf = (field) => ({ $dateToString: { format: DAY_FORMAT, date: field, timezone: 'UTC' } });

function breachPipeline(w) {
  return [
    { $match: breachMatch(w) },
    {
      $group: {
        _id: dayOf('$timestamp'),
        breaches: { $sum: 1 },
        devices: { $addToSet: '$deviceId' }
      }
    },
    { $sort: { _id: 1 } },
    { $project: { _id: 0, day: '$_id', breaches: 1, devices: { $size: '$devices' } } }
  ];
}

function peakPipeline(w) {
  return [
    { $match: readingMatch(w) },
    // highest value first, and the earliest reading among equal values, so $first picks the peak
    { $sort: { value: -1, timestamp: 1 } },
    {
      $group: {
        _id: { day: dayOf('$timestamp'), deviceId: '$metadata.deviceId' },
        peak: { $first: '$value' },
        peakAt: { $first: '$timestamp' },
        readings: { $sum: 1 }
      }
    },
    { $sort: { '_id.day': 1, '_id.deviceId': 1 } },
    { $project: { _id: 0, day: '$_id.day', deviceId: '$_id.deviceId', peak: 1, peakAt: 1, readings: 1 } }
  ];
}

function volatilityPipeline(w, limit) {
  return [
    { $match: readingMatch(w) },
    {
      $group: {
        _id: { deviceId: '$metadata.deviceId', sensorType: '$metadata.sensorType' },
        stdDev: { $stdDevPop: '$value' },
        min: { $min: '$value' },
        max: { $max: '$value' },
        readings: { $sum: 1 }
      }
    },
    { $match: { readings: { $gte: MIN_READINGS_FOR_VOLATILITY } } },
    { $sort: { stdDev: -1, '_id.deviceId': 1, '_id.sensorType': 1 } },
    { $limit: limit },
    { $project: { _id: 0, deviceId: '$_id.deviceId', sensorType: '$_id.sensorType', stdDev: 1, min: 1, max: 1, readings: 1 } }
  ];
}

/** The daily breach aggregation pipeline. Pure: returns the stages only. */
function buildBreachPipeline(options = {}) {
  return breachPipeline(windowFor(options, null));
}

/** The daily peak aggregation pipeline. Pure: returns the stages only. */
function buildPeakPipeline(options = {}) {
  const opts = options || {};
  return peakPipeline(windowFor(opts, optionalSensor(opts.sensorType, DEFAULT_PEAK_SENSOR_TYPE)));
}

/** The volatility aggregation pipeline ($stdDevPop per device and sensor type). Pure: returns the stages only. */
function buildVolatilityPipeline(options = {}) {
  const opts = options || {};
  const w = windowFor(opts, optionalSensor(opts.sensorType, null));
  return volatilityPipeline(w, checkLimit(opts.limit));
}

// ---------------------------------------------------------------- JavaScript path (offline stores)

function dayKey(date) {
  return date.toISOString().slice(0, 10);
}

function groupBreaches(docs) {
  const days = new Map();
  for (const doc of docs) {
    const key = dayKey(doc.timestamp);
    let entry = days.get(key);
    if (!entry) {
      entry = { breaches: 0, devices: new Set() };
      days.set(key, entry);
    }
    entry.breaches += 1;
    entry.devices.add(doc.deviceId);
  }
  return Array.from(days.keys())
    .sort()
    .map((day) => ({ day, breaches: days.get(day).breaches, devices: days.get(day).devices.size }));
}

function groupPeaks(docs) {
  const groups = new Map();
  for (const doc of docs) {
    const day = dayKey(doc.timestamp);
    const deviceId = doc.metadata.deviceId;
    const key = JSON.stringify([day, deviceId]);
    let g = groups.get(key);
    if (!g) {
      g = { day, deviceId, peak: doc.value, peakAt: doc.timestamp, readings: 0 };
      groups.set(key, g);
    }
    g.readings += 1;
    const later = doc.timestamp.getTime() > g.peakAt.getTime();
    if (doc.value > g.peak || (doc.value === g.peak && !later)) {
      g.peak = doc.value;
      g.peakAt = doc.timestamp;
    }
  }
  return Array.from(groups.values())
    .sort((a, b) => (a.day === b.day ? (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0) : a.day < b.day ? -1 : 1))
    .map((g) => ({ day: g.day, deviceId: g.deviceId, peak: g.peak, peakAt: g.peakAt, readings: g.readings }));
}

function groupVolatility(docs, limit) {
  const series = new Map();
  for (const doc of docs) {
    const deviceId = doc.metadata.deviceId;
    const sensorType = doc.metadata.sensorType;
    const key = JSON.stringify([deviceId, sensorType]);
    let s = series.get(key);
    if (!s) {
      s = { deviceId, sensorType, values: [] };
      series.set(key, s);
    }
    s.values.push(doc.value);
  }
  const rows = [];
  for (const s of series.values()) {
    if (s.values.length < MIN_READINGS_FOR_VOLATILITY) continue;
    const n = s.values.length;
    const mean = s.values.reduce((sum, v) => sum + v, 0) / n;
    const variance = s.values.reduce((sum, v) => sum + (v - mean) * (v - mean), 0) / n;
    rows.push({
      deviceId: s.deviceId,
      sensorType: s.sensorType,
      stdDev: Math.sqrt(variance),
      min: s.values.reduce((lo, v) => (v < lo ? v : lo), Infinity),
      max: s.values.reduce((hi, v) => (v > hi ? v : hi), -Infinity),
      readings: n
    });
  }
  rows.sort((a, b) => {
    if (a.stdDev !== b.stdDev) return b.stdDev - a.stdDev;
    if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
    return a.sensorType < b.sensorType ? -1 : a.sensorType > b.sensorType ? 1 : 0;
  });
  return rows.slice(0, limit);
}

// ---------------------------------------------------------------- targets and public functions

/**
 * The rule audit collection. A connection gives its rule_audit_logs collection;
 * a collection, or a function that returns one, is used as it is.
 */
function resolveAuditCollection(target) {
  if (target && typeof target.collection === 'function' && typeof target.find !== 'function') {
    if (target.mode === 'reconnecting') throw new Error('database is reconnecting; try again shortly');
    return target.collection(AUDIT_COLLECTION);
  }
  return resolveCollection(target);
}

/** Daily breach counts from the rule audit log, oldest day first. Rejects with TypeError or RangeError for bad input. */
async function getDailyBreaches(target, options = {}) {
  const opts = options || {};
  const w = windowFor(opts, null);
  const collection = resolveAuditCollection(target);
  if (typeof collection.aggregate === 'function') {
    return collection.aggregate(breachPipeline(w), { allowDiskUse: true }).toArray();
  }
  return groupBreaches(await collection.find(breachMatch(w)).toArray());
}

/** The highest temperature (or chosen sensor) of each device on each day, by day then device. */
async function getPeakTemperatures(target, options = {}) {
  const opts = options || {};
  const w = windowFor(opts, optionalSensor(opts.sensorType, DEFAULT_PEAK_SENSOR_TYPE));
  const collection = resolveCollection(target);
  if (typeof collection.aggregate === 'function') {
    return collection.aggregate(peakPipeline(w), { allowDiskUse: true }).toArray();
  }
  return groupPeaks(await collection.find(readingMatch(w)).toArray());
}

/** The devices whose readings swing the most (population standard deviation), highest first. */
async function getMostVolatileDevices(target, options = {}) {
  const opts = options || {};
  const w = windowFor(opts, optionalSensor(opts.sensorType, null));
  const limit = checkLimit(opts.limit);
  const collection = resolveCollection(target);
  if (typeof collection.aggregate === 'function') {
    return collection.aggregate(volatilityPipeline(w, limit), { allowDiskUse: true }).toArray();
  }
  return groupVolatility(await collection.find(readingMatch(w)).toArray(), limit);
}

/** Binds a connection (or collections) once. Returns the three functions with the same arguments. */
function createAnomalyStats(target) {
  if (!target) throw new TypeError('anomaly stats need a collection or a database connection');
  return {
    getDailyBreaches: (options) => getDailyBreaches(target, options),
    getPeakTemperatures: (options) => getPeakTemperatures(target, options),
    getMostVolatileDevices: (options) => getMostVolatileDevices(target, options)
  };
}

module.exports = {
  DEFAULT_DAYS,
  MAX_DAYS,
  DEFAULT_PEAK_SENSOR_TYPE,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MIN_READINGS_FOR_VOLATILITY,
  buildBreachPipeline,
  buildPeakPipeline,
  buildVolatilityPipeline,
  getDailyBreaches,
  getPeakTemperatures,
  getMostVolatileDevices,
  createAnomalyStats
};
