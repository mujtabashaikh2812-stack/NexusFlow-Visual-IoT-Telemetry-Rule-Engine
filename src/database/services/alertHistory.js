'use strict';

/**
 * Outbound alert history and cooldown tracker.
 *
 * Remembers every alert that was sent for one (rule, device, channel) and answers
 * one question for the dispatcher: "has this same alert already gone out inside the
 * cooldown window?" Without it, a reading that stays over a threshold would send an
 * SMS or a webhook on every single reading.
 *
 * This module records and gates dispatches. It never sends anything. The SMS and
 * webhook dispatchers (owned by the lead, in src/alerts) call shouldDispatch() before
 * they send, and recordDispatch() after they have sent.
 *
 * Fields of one history record, in plain English:
 *  - ruleId: the rule that fired (text, 1 to 64 characters, trimmed).
 *  - deviceId: the device whose reading fired it (text, 1 to 64 characters, trimmed).
 *  - channel: how the alert went out: 'sms', 'webhook' or 'email'.
 *  - triggerValue: the reading that crossed the limit (a finite number).
 *  - threshold: the limit the rule compares against (a finite number).
 *  - dispatchedAt: the moment the alert was recorded as sent (a Date, defaults to now).
 *  - cooldownMs: how long, in milliseconds, the same alert is held back after this
 *    dispatch (a whole number, 0 or more). Stored so an audit can see which window applied.
 *
 * Window: the default is 5 minutes (DEFAULT_COOLDOWN_MS). The ALERT_COOLDOWN_MS
 * environment variable changes it for every store; the cooldownMs option changes it for
 * one store; a cooldownMs field on one call changes it for that call only.
 *
 * Index: the collection has one index, { ruleId, deviceId, channel, dispatchedAt: -1 }
 * (ALERT_INDEX). Every cooldown check asks for the newest dispatch of one
 * (rule, device, channel): an equality match on the first three fields, then a sort on
 * the last. With this index MongoDB reads a single index entry instead of scanning the
 * collection. It is declared once, here, so the tests can check that the real
 * collection really has it. The store creates it the first time it touches the collection.
 *
 * No mongoose schema is declared. The collection is a plain one, so validation lives in
 * validateAlertPayload(), and the in-memory fallback answers the same calls.
 *
 * Every store call (recordDispatch, isCoolingDown, shouldDispatch, clearHistory) returns
 * { status, body } with HTTP-like codes:
 *  - 200 ok
 *  - 201 created (a dispatch was recorded)
 *  - 400 invalid input (a message says which field is wrong)
 *  - 409 conflict (the alert is still inside its cooldown window, so it was not recorded again)
 *  - 503 the database could not be reached, so the decision could not be made
 *
 * Nothing connects at require time, and this module never opens a connection itself.
 * The database comes from the shared dbConnection singleton unless one is passed in.
 */

const { getDatabase } = require('../dbConnection');

const DEFAULT_COOLDOWN_MS = 300000; // 5 minutes
const ALERT_COLLECTION = 'alert_history';
const CHANNELS = Object.freeze(['sms', 'webhook', 'email']);
const COOLDOWN_ENV = 'ALERT_COOLDOWN_MS';
const MAX_TEXT_LENGTH = 64;
const ALERT_INDEX = Object.freeze({
  name: 'alert_history_cooldown_lookup',
  key: Object.freeze({ ruleId: 1, deviceId: 1, channel: 1, dispatchedAt: -1 })
});

// ------------------------------------------------------------- small helpers

function reply(status, body) {
  return { status, body };
}

function badRequest(error) {
  return reply(400, { error });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

/** An environment value with surrounding spaces removed, or undefined when it is missing or blank. */
function envValue(env, name) {
  const raw = env[name];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** A Date for a Date or a number of milliseconds, or null when the value is neither. */
function toDate(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? new Date(value.getTime()) : null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const d = new Date(value);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  return null;
}

function isWholeMs(value) {
  return Number.isInteger(value) && value >= 0;
}

/** Error text that is safe to log: connection strings are masked, only the first line is kept. */
function redact(err) {
  const raw = err && err.message ? String(err.message) : String(err);
  return raw.replace(/mongodb(\+srv)?:\/\/[^\s'"]+/gi, 'mongodb$1://<hidden>').split('\n')[0];
}

// --------------------------------------------------------------- validation

/** Trimmed text of 1 to MAX_TEXT_LENGTH characters, or an error sentence. */
function checkText(value, field) {
  const required = `${field} is required: text of 1 to ${MAX_TEXT_LENGTH} characters`;
  if (typeof value !== 'string') return { error: required };
  const text = value.trim();
  if (text.length === 0) return { error: required };
  if (text.length > MAX_TEXT_LENGTH) return { error: `${field} must be at most ${MAX_TEXT_LENGTH} characters` };
  return { value: text };
}

/** The key of one alert: ruleId, deviceId and channel. Returns { value } or { error }. */
function parseAlertKey(input) {
  if (!isPlainObject(input)) return { error: 'the alert key must be an object with ruleId, deviceId and channel' };
  const ruleId = checkText(input.ruleId, 'ruleId');
  if (ruleId.error) return ruleId;
  const deviceId = checkText(input.deviceId, 'deviceId');
  if (deviceId.error) return deviceId;
  const channel = typeof input.channel === 'string' ? input.channel.trim() : input.channel;
  if (!CHANNELS.includes(channel)) return { error: `channel must be one of: ${CHANNELS.join(', ')}` };
  return { value: { ruleId: ruleId.value, deviceId: deviceId.value, channel } };
}

/**
 * Checks one alert payload (the same shape for the gate and for the record).
 * Returns { value: { ruleId, deviceId, channel, triggerValue, threshold, cooldownMs? } } or { error }.
 * cooldownMs is only present when the caller set it.
 */
function validateAlertPayload(payload) {
  if (!isPlainObject(payload)) {
    return { error: 'payload must be an object with ruleId, deviceId, channel, triggerValue and threshold' };
  }
  if (Object.keys(payload).length === 0) {
    return { error: 'payload is empty: send ruleId, deviceId, channel, triggerValue and threshold' };
  }
  const key = parseAlertKey(payload);
  if (key.error) return key;
  if (typeof payload.triggerValue !== 'number' || !Number.isFinite(payload.triggerValue)) {
    return { error: 'triggerValue must be a finite number' };
  }
  if (typeof payload.threshold !== 'number' || !Number.isFinite(payload.threshold)) {
    return { error: 'threshold must be a finite number' };
  }
  const value = { ...key.value, triggerValue: payload.triggerValue, threshold: payload.threshold };
  if (payload.cooldownMs !== undefined) {
    if (!isWholeMs(payload.cooldownMs)) return { error: 'cooldownMs must be a whole number of milliseconds, 0 or more' };
    value.cooldownMs = payload.cooldownMs;
  }
  return { value };
}

/**
 * Pure builder for one history record.
 * options: dispatchedAt (Date or ms, default now), defaultCooldownMs (used when the payload has none).
 * Returns { record } or { error }.
 */
function buildAlertRecord(payload, options) {
  const opts = options || {};
  const checked = validateAlertPayload(payload);
  if (checked.error) return { error: checked.error };
  const dispatchedAt = opts.dispatchedAt === undefined ? new Date() : toDate(opts.dispatchedAt);
  if (!dispatchedAt) return { error: 'dispatchedAt must be a valid time' };
  const v = checked.value;
  const fallback = opts.defaultCooldownMs === undefined ? DEFAULT_COOLDOWN_MS : opts.defaultCooldownMs;
  return {
    record: {
      ruleId: v.ruleId,
      deviceId: v.deviceId,
      channel: v.channel,
      triggerValue: v.triggerValue,
      threshold: v.threshold,
      dispatchedAt,
      cooldownMs: v.cooldownMs === undefined ? fallback : v.cooldownMs
    }
  };
}

/**
 * Pure cooldown rule. The window is open while lastDispatchedAt + cooldownMs is later than now.
 * A dispatch exactly one window old is allowed again. Returns { coolingDown, remainingMs }, remainingMs whole ms.
 */
function evaluateCooldown(lastDispatchedAt, cooldownMs, now) {
  if (!(lastDispatchedAt instanceof Date) || !isWholeMs(cooldownMs) || !(now instanceof Date)) {
    return { coolingDown: false, remainingMs: 0 };
  }
  const endsAt = lastDispatchedAt.getTime() + cooldownMs;
  const remainingMs = endsAt - now.getTime();
  if (remainingMs > 0) return { coolingDown: true, remainingMs };
  return { coolingDown: false, remainingMs: 0 };
}

/**
 * The store's default window, in whole milliseconds. Order: the cooldownMs option,
 * then ALERT_COOLDOWN_MS (blank counts as not set), then DEFAULT_COOLDOWN_MS.
 * Throws RangeError for a bad configured value, because that is a setup mistake, not a request.
 */
function resolveCooldownMs(options, env = process.env) {
  const opts = options || {};
  let value;
  let label = 'cooldownMs';
  if (opts.cooldownMs !== undefined) {
    value = opts.cooldownMs;
  } else {
    const raw = envValue(env, COOLDOWN_ENV);
    if (raw !== undefined) {
      value = Number(raw);
      label = COOLDOWN_ENV;
    } else {
      value = DEFAULT_COOLDOWN_MS;
    }
  }
  if (!isWholeMs(value)) {
    throw new RangeError(`${label} must be a whole number of milliseconds, 0 or more (got ${String(value)})`);
  }
  return value;
}

function hasCondition(filter) {
  return isPlainObject(filter) && Object.keys(filter).some((key) => filter[key] !== undefined);
}

// -------------------------------------------------------------------- store

/**
 * Builds a cooldown store.
 *
 * options:
 *  - db: a database with collection(name), e.g. the shared DatabaseConnection, a native Db,
 *    or the in-memory InMemoryStore. Default: the dbConnection singleton (resolved on each call).
 *  - cooldownMs: default window for this store (see resolveCooldownMs).
 *  - clock: function returning the current time as a Date (default: new Date()). Tests inject this.
 *  - logger: optional { warn() } for a line when the store is unavailable.
 *  - collectionName: default ALERT_COLLECTION. The verify script uses a temporary one.
 */
function getAlertHistoryStore(options) {
  const opts = options || {};
  const cooldownMs = resolveCooldownMs(opts);
  const collectionName = opts.collectionName === undefined ? ALERT_COLLECTION : opts.collectionName;
  if (typeof collectionName !== 'string' || collectionName.trim() === '') {
    throw new TypeError('collectionName must be a non-empty text');
  }
  const clock = opts.clock === undefined ? () => new Date() : opts.clock;
  if (typeof clock !== 'function') throw new TypeError('clock must be a function that returns the current time');
  const logger = opts.logger || null;
  const source = opts.db || null;
  let indexReady = null;

  function log(level, message) {
    try {
      const fn = logger && logger[level];
      if (typeof fn === 'function') fn.call(logger, message);
    } catch (e) {
      // logging must never break a decision
    }
  }

  function readClock() {
    return toDate(clock());
  }

  /** Runs work(collection) after the index exists. Any database failure becomes a 503, never a throw. */
  async function withCollection(work) {
    try {
      const col = (source || getDatabase()).collection(collectionName);
      if (!indexReady) {
        indexReady = col.createIndex({ ...ALERT_INDEX.key }, { name: ALERT_INDEX.name }).catch((err) => {
          indexReady = null; // try again on the next call
          throw err;
        });
      }
      await indexReady;
      return await work(col);
    } catch (err) {
      log('warn', `[alertHistory] store unavailable: ${redact(err)}`);
      return reply(503, { error: 'alert history is unavailable right now, so the cooldown decision could not be made' });
    }
  }

  /** Newest recorded dispatch of one key, and whether it is still inside the window at `now`. */
  async function findLastDispatch(col, key, windowMs, now) {
    const [last] = await col
      .find({ ruleId: key.ruleId, deviceId: key.deviceId, channel: key.channel })
      .sort({ dispatchedAt: -1 })
      .limit(1)
      .toArray();
    const lastDispatchedAt = last ? toDate(last.dispatchedAt) : null;
    return { lastDispatchedAt, ...evaluateCooldown(lastDispatchedAt, windowMs, now) };
  }

  /** Writes one dispatch. Refuses (409) when the same alert is still inside its window. */
  async function recordDispatch(payload) {
    const now = readClock();
    if (!now) return reply(503, { error: 'the clock returned an invalid time, so the dispatch could not be recorded' });
    const built = buildAlertRecord(payload, { dispatchedAt: now, defaultCooldownMs: cooldownMs });
    if (built.error) return badRequest(built.error);
    const record = built.record;
    return withCollection(async (col) => {
      const last = await findLastDispatch(col, record, record.cooldownMs, record.dispatchedAt);
      if (last.coolingDown) {
        return reply(409, {
          error: 'this alert is still inside its cooldown window, so it was not recorded again',
          remainingMs: last.remainingMs,
          lastDispatchedAt: last.lastDispatchedAt.toISOString()
        });
      }
      await col.insertOne({ ...record });
      return reply(201, { record: { ...record } });
    });
  }

  /** Reports whether the same (rule, device, channel) is still cooling down. */
  async function isCoolingDown(input) {
    const key = parseAlertKey(input);
    if (key.error) return badRequest(key.error);
    let windowMs = cooldownMs;
    if (input.cooldownMs !== undefined) {
      if (!isWholeMs(input.cooldownMs)) return badRequest('cooldownMs must be a whole number of milliseconds, 0 or more');
      windowMs = input.cooldownMs;
    }
    const now = input.now === undefined ? readClock() : toDate(input.now);
    if (!now) return badRequest('now must be a Date or a number of milliseconds since 1970');
    return withCollection(async (col) => {
      const last = await findLastDispatch(col, key.value, windowMs, now);
      return reply(200, {
        coolingDown: last.coolingDown,
        lastDispatchedAt: last.lastDispatchedAt ? last.lastDispatchedAt.toISOString() : null,
        remainingMs: last.remainingMs
      });
    });
  }

  /** The one call the dispatcher makes before sending. Does not record anything. */
  async function shouldDispatch(payload) {
    const checked = validateAlertPayload(payload);
    if (checked.error) return badRequest(checked.error);
    const windowMs = checked.value.cooldownMs === undefined ? cooldownMs : checked.value.cooldownMs;
    const now = readClock();
    if (!now) return reply(503, { error: 'the clock returned an invalid time, so the cooldown decision could not be made' });
    return withCollection(async (col) => {
      const last = await findLastDispatch(col, checked.value, windowMs, now);
      if (last.coolingDown) return reply(200, { allowed: false, reason: 'cooldown_active', remainingMs: last.remainingMs });
      return reply(200, { allowed: true, reason: 'no_recent_alert', remainingMs: 0 });
    });
  }

  /** Housekeeping. Refuses an empty filter so the whole history cannot be wiped by accident. */
  async function clearHistory(filter) {
    if (!hasCondition(filter)) {
      return badRequest('clearHistory needs a filter with at least one condition; an empty filter would wipe the whole alert history, so it is refused');
    }
    return withCollection(async (col) => {
      const result = await col.deleteMany({ ...filter });
      return reply(200, { deletedCount: result.deletedCount || 0 });
    });
  }

  return { recordDispatch, isCoolingDown, shouldDispatch, clearHistory, cooldownMs, collectionName };
}

module.exports = {
  DEFAULT_COOLDOWN_MS,
  ALERT_COLLECTION,
  CHANNELS,
  ALERT_INDEX,
  COOLDOWN_ENV,
  MAX_TEXT_LENGTH,
  resolveCooldownMs,
  validateAlertPayload,
  buildAlertRecord,
  evaluateCooldown,
  getAlertHistoryStore
};
