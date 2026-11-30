'use strict';

/**
 * Fast range queries for the live dashboard charts, over the TelemetryPoint
 * time-series collection.
 *
 *   getRecentReadings(target, deviceId, sensorType, minutes = 5, options?)
 *
 * Returns the readings of one device and one sensor type from the last
 * `minutes` minutes, oldest first, ready to plot: [{ timestamp, value, unit }]
 * (unit is null when the reading has none).
 *
 *  - The filter pins metadata.deviceId, metadata.sensorType and a timestamp
 *    range, so it is served by the compound index { 'metadata.deviceId': 1,
 *    timestamp: -1 } (see ../indexes/timeSeriesIndexes.js).
 *  - Only the newest `limit` readings are returned when the window holds more
 *    (default 10000, at most 100000). One chart request never pulls an unbounded result.
 *  - deviceId must be a plain device ID (letters, digits, "_" and "-"), and
 *    sensorType a plain non-empty string of up to 64 characters. Objects are
 *    refused, so a request cannot put a query operator into the filter.
 *  - options.now fixes the end of the window (default: the current time).
 *
 * target is a MongoDB collection, a function that returns one, an in-memory
 * collection, or a DatabaseConnection. A DatabaseConnection that is reconnecting
 * is refused instead of being answered from its temporary in-memory copy.
 *
 * createQueryService(target) binds the target once and returns
 * { getRecentReadings(deviceId, sensorType, minutes = 5, options) }.
 *
 * Loading this file never touches the network and never starts a timer.
 */

const { COLLECTION_NAME } = require('../models/TelemetryPoint');
const { DEVICE_ID_PATTERN } = require('../models/Device');

const DEFAULT_MINUTES = 5;
const MAX_MINUTES = 1440; // one day: the live-chart service is not a history export
const DEFAULT_LIMIT = 10000;
const MAX_LIMIT = 100000;
const MAX_SENSOR_TYPE_LENGTH = 64;
const MS_PER_MINUTE = 60000;

function resolveCollection(target) {
  if (!target) throw new TypeError('queryService needs a collection or a database connection');
  if (typeof target === 'function') {
    const collection = target();
    if (!collection || typeof collection.find !== 'function') {
      throw new TypeError('the function passed to queryService must return a collection');
    }
    return collection;
  }
  if (typeof target.find === 'function') return target;
  if (typeof target.collection === 'function') {
    if (target.mode === 'reconnecting') throw new Error('database is reconnecting; try again shortly');
    return target.collection(COLLECTION_NAME);
  }
  throw new TypeError('target must be a collection, a function returning one, or a database connection');
}

function checkDeviceId(deviceId) {
  if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId)) {
    throw new TypeError('deviceId must be a device ID of letters, digits, "_" and "-" (1 to 64 characters)');
  }
  return deviceId;
}

function checkSensorType(sensorType) {
  const text = typeof sensorType === 'string' ? sensorType.trim() : '';
  if (text.length === 0 || text.length > MAX_SENSOR_TYPE_LENGTH) {
    throw new TypeError(`sensorType must be text of 1 to ${MAX_SENSOR_TYPE_LENGTH} characters`);
  }
  return text;
}

function checkMinutes(minutes) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_MINUTES) {
    throw new RangeError(`minutes must be a number above 0 and at most ${MAX_MINUTES} (got ${String(minutes)})`);
  }
  return minutes;
}

function checkLimit(limit) {
  if (!Number.isFinite(limit) || limit < 1 || Math.floor(limit) !== limit || limit > MAX_LIMIT) {
    throw new RangeError(`limit must be a whole number from 1 to ${MAX_LIMIT} (got ${String(limit)})`);
  }
  return limit;
}

function checkNow(now) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new TypeError('options.now must be a valid date');
  return date;
}

/**
 * The readings of one device and sensor type from the last `minutes` minutes,
 * oldest first. Rejects with TypeError or RangeError for bad input, before any
 * database call is made.
 */
async function getRecentReadings(target, deviceId, sensorType, minutes = DEFAULT_MINUTES, options = {}) {
  const device = checkDeviceId(deviceId);
  const sensor = checkSensorType(sensorType);
  const span = checkMinutes(minutes);
  const opts = options || {};
  const limit = checkLimit(opts.limit === undefined ? DEFAULT_LIMIT : opts.limit);
  const end = opts.now === undefined ? new Date() : checkNow(opts.now);
  const since = new Date(end.getTime() - span * MS_PER_MINUTE);

  const collection = resolveCollection(target);
  const filter = {
    'metadata.deviceId': device,
    'metadata.sensorType': sensor,
    timestamp: { $gte: since }
  };
  const docs = await collection.find(filter).sort({ timestamp: -1 }).limit(limit).toArray();
  // The query reads newest first (so the limit keeps the latest readings); a chart wants oldest first.
  return docs
    .map((doc) => ({ timestamp: doc.timestamp, value: doc.value, unit: doc.unit === undefined ? null : doc.unit }))
    .reverse();
}

/** Binds a collection or connection once. Returns { getRecentReadings(deviceId, sensorType, minutes = 5, options) }. */
function createQueryService(target) {
  if (!target) throw new TypeError('queryService needs a collection or a database connection');
  return {
    getRecentReadings: (deviceId, sensorType, minutes = DEFAULT_MINUTES, options) =>
      getRecentReadings(target, deviceId, sensorType, minutes, options)
  };
}

module.exports = {
  DEFAULT_MINUTES,
  MAX_MINUTES,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  getRecentReadings,
  createQueryService,
  // shared input checks and target resolution, reused by the aggregation pipelines (Day 14)
  resolveCollection,
  checkDeviceId,
  checkSensorType,
  checkNow
};
