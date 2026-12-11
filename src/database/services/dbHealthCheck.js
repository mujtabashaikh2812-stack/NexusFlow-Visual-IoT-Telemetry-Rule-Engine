'use strict';

/**
 * Database health exporter.
 *
 * Builds one health report for the database: how the connection is doing, how many
 * documents each important collection holds, and how long a small write probe takes.
 * A web route can return the report as JSON so a person or a monitor can see at a glance
 * whether the database is fine, slow, or down.
 *
 * This module only reads and measures. It never changes real data (the write probe uses
 * its own collection and removes its own documents), it never opens a connection itself,
 * and it never binds a port. registerHealthCheckRoute() attaches a handler to any router
 * object that has a get(path, handler) method; the caller owns the server.
 *
 * Fields of the health body, in plain English:
 *  - status: 'ok' (everything fine), 'degraded' (working, but slow writes or some
 *    collection could not be read) or 'down' (no usable database connection, or every
 *    collection read failed).
 *  - mode: 'mongodb' (talking to the real database), 'memory' (the in-memory fallback,
 *    also used while reconnecting) or 'disconnected'.
 *  - connection: { state, host, database }. state is the raw connection state
 *    ('mongodb', 'reconnecting', 'memory' or 'disconnected'); host has no credentials.
 *  - collections: one entry per collection, { name, count }. count is a number, or null
 *    when the read failed. A failed read is never reported as 0.
 *  - collectionErrors: { name, message } for each failed read or failed write probe.
 *    The message is redacted (connection strings are masked, only the first line is kept).
 *  - writeLatency: { samples, minMs, avgMs, p95Ms, maxMs } for the write probe, or null
 *    when no probe ran.
 *  - checkedAt: the time of the check, ISO text.
 *  - uptimeSeconds: seconds since the current connection was made, or null.
 *  - version: DB_HEALTH_VERSION, the shape version of this body.
 *
 * HTTP-like codes returned with the body: 200 for 'ok' and 'degraded', 503 for 'down'.
 * If the check itself fails in an unexpected way, the result is { status: 503,
 * body: { status: 'down', error: '<redacted>' } } and nothing is thrown.
 *
 * Write probe: measureWriteLatency() inserts a few small documents into
 * HEALTH_PROBE_COLLECTION, times each insert with process.hrtime.bigint(), then deletes
 * exactly the documents it wrote. The number of probes is 5 by default and can be set with
 * the DB_HEALTH_WRITE_SAMPLES environment variable (0 turns the probe off, the maximum is 100).
 *
 * Classification:
 *  - 'down' when mode is 'disconnected' or every collection read failed.
 *  - 'degraded' when avgMs is above DEGRADED_AVG_WRITE_MS or collectionErrors is not empty.
 *  - 'ok' otherwise.
 */

const { randomUUID } = require('node:crypto');
const { getDatabase } = require('../dbConnection');

const DB_HEALTH_VERSION = 1;
const DEFAULT_COLLECTIONS = Object.freeze([
  'telemetry_points',
  'devices',
  'rule_definitions',
  'rule_audit_logs',
  'alert_history'
]);
const HEALTH_PROBE_COLLECTION = 'db_health_probe';
const WRITE_PROBE_ENV = 'DB_HEALTH_WRITE_SAMPLES';
const DEGRADED_AVG_WRITE_MS = 50;
const DEFAULT_WRITE_SAMPLES = 5;
const MAX_WRITE_SAMPLES = 100;
const DEFAULT_ROUTE = '/api/health/database';
const STATUS_CODES = Object.freeze({ ok: 200, degraded: 200, down: 503 });
const KNOWN_STATES = Object.freeze(['mongodb', 'memory', 'reconnecting', 'disconnected']);
const REDACTED = '<redacted>';

// ------------------------------------------------------------- small helpers

function reply(status, body) {
  return { status, body };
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

function isWholeCount(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

/** Masks connection strings and keeps only the first line. Used for every text that leaves this module. */
function redactText(text) {
  return String(text).replace(/mongodb(\+srv)?:\/\/[^\s'"]+/gi, 'mongodb$1://<hidden>').split('\n')[0];
}

function redact(err) {
  return redactText(err && err.message ? err.message : err);
}

// --------------------------------------------------------------- pure helpers

/**
 * Min, average, nearest-rank p95 and max of a list of millisecond samples, one decimal place.
 * Pure: the input array is not changed (the sort runs on a copy). Empty input gives nulls, not NaN.
 */
function statsFromSamples(samples) {
  const values = Array.isArray(samples)
    ? samples.filter((v) => typeof v === 'number' && Number.isFinite(v))
    : [];
  if (values.length === 0) {
    return { samples: 0, minMs: null, avgMs: null, p95Ms: null, maxMs: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const rank = Math.ceil(0.95 * sorted.length);
  return {
    samples: sorted.length,
    minMs: round1(sorted[0]),
    avgMs: round1(sum / sorted.length),
    p95Ms: round1(sorted[rank - 1]),
    maxMs: round1(sorted[sorted.length - 1])
  };
}

/**
 * Number of write probes: options.writeSamples when given, else DB_HEALTH_WRITE_SAMPLES,
 * else 5. A bad value throws RangeError (a setup mistake, reported as 503 by getDatabaseHealth).
 */
function resolveWriteSamples(explicit, env = process.env) {
  if (explicit !== undefined) {
    if (!isWholeCount(explicit, 0, MAX_WRITE_SAMPLES)) {
      throw new RangeError(`writeSamples must be a whole number from 0 to ${MAX_WRITE_SAMPLES}`);
    }
    return explicit;
  }
  const raw = envValue(env, WRITE_PROBE_ENV);
  if (raw === undefined) return DEFAULT_WRITE_SAMPLES;
  const value = Number(raw);
  if (!isWholeCount(value, 0, MAX_WRITE_SAMPLES)) {
    throw new RangeError(`${WRITE_PROBE_ENV} must be a whole number from 0 to ${MAX_WRITE_SAMPLES} (got ${raw})`);
  }
  return value;
}

/** Works out the body mode and connection details from whatever database object was given. */
function describeConnection(db, now) {
  let state;
  if (typeof db.mode === 'string') state = db.mode;
  else if (typeof db.databaseName === 'string') state = 'mongodb'; // a native driver database
  else state = 'memory'; // an in-memory store
  const known = KNOWN_STATES.includes(state);
  let mode = 'memory';
  if (state === 'mongodb') mode = 'mongodb';
  else if (!known || state === 'disconnected') mode = 'disconnected';

  const stats = typeof db.getStats === 'function' ? db.getStats() || {} : {};
  const host = typeof stats.host === 'string' ? redactText(stats.host) : null;
  let database = null;
  if (typeof stats.database === 'string') database = redactText(stats.database);
  else if (typeof db.databaseName === 'string') database = redactText(db.databaseName);

  let uptimeSeconds = null;
  if (mode !== 'disconnected' && typeof stats.connectedAt === 'string') {
    const since = Date.parse(stats.connectedAt);
    if (Number.isFinite(since) && now.getTime() >= since) uptimeSeconds = round1((now.getTime() - since) / 1000);
  }
  return {
    mode,
    connection: { state: known ? state : redactText(state), host, database },
    uptimeSeconds
  };
}

/** 'down', 'degraded' or 'ok' from the parts of one report. Pure. */
function classifyHealth({ mode, collections, collectionErrors, writeLatency }) {
  const allReadsFailed = collections.length > 0 && collections.every((c) => c.count === null);
  if (mode === 'disconnected' || allReadsFailed) return 'down';
  const slowWrites = Boolean(writeLatency) && writeLatency.avgMs !== null && writeLatency.avgMs > DEGRADED_AVG_WRITE_MS;
  if (slowWrites || collectionErrors.length > 0) return 'degraded';
  return 'ok';
}

// ----------------------------------------------------------- database reads

/** Counts documents in each named collection. A failed read gives count null and one error entry. */
async function readCollections(db, names) {
  const collections = [];
  const collectionErrors = [];
  for (const name of names) {
    try {
      const count = await db.collection(name).countDocuments({});
      if (!isWholeCount(count, 0, Number.MAX_SAFE_INTEGER)) throw new TypeError('the count was not a whole number');
      collections.push({ name, count });
    } catch (err) {
      collections.push({ name, count: null });
      collectionErrors.push({ name, message: redact(err) });
    }
  }
  return { collections, collectionErrors };
}

/**
 * Runs `samples` small inserts into HEALTH_PROBE_COLLECTION, timing each one, and removes
 * exactly the documents it wrote (even when an insert fails). Returns the raw ms samples.
 */
async function measureWriteLatency(db, options) {
  const opts = options || {};
  const samples = opts.samples === undefined ? resolveWriteSamples(undefined, opts.env || process.env) : opts.samples;
  if (!isWholeCount(samples, 1, MAX_WRITE_SAMPLES)) {
    throw new RangeError(`samples must be a whole number from 1 to ${MAX_WRITE_SAMPLES}`);
  }
  const col = db.collection(HEALTH_PROBE_COLLECTION);
  const runId = randomUUID();
  const timings = [];
  try {
    for (let i = 0; i < samples; i += 1) {
      const start = process.hrtime.bigint();
      await col.insertOne({ probeRun: runId, seq: i, at: Date.now() });
      const end = process.hrtime.bigint();
      timings.push(Number(end - start) / 1e6);
    }
  } finally {
    await col.deleteMany({ probeRun: runId });
  }
  return timings;
}

// ------------------------------------------------------------------ report

/**
 * Builds the health report. Never throws.
 *
 * options:
 *  - db: anything with collection(name) (the shared DatabaseConnection, a native Db or an
 *    InMemoryStore). Default: the dbConnection singleton, resolved on each call.
 *  - collections: names to count. Default DEFAULT_COLLECTIONS.
 *  - writeSamples: number of write probes. Default from DB_HEALTH_WRITE_SAMPLES, else 5.
 *  - now: the time of the check (Date or ms). Default: the current time. Tests inject this.
 *  - measureWrite: function (db, { samples }) returning ms samples. Default measureWriteLatency.
 *  - logger: optional { warn() } used for one redacted line when the check fails.
 *
 * Returns { status: <HTTP-like code>, body }.
 */
async function getDatabaseHealth(options) {
  const opts = options || {};
  try {
    const db = opts.db === undefined ? getDatabase() : opts.db;
    if (!db || typeof db.collection !== 'function') throw new TypeError('db must offer collection(name)');

    const names = opts.collections === undefined ? DEFAULT_COLLECTIONS : opts.collections;
    if (!Array.isArray(names) || names.some((n) => typeof n !== 'string' || n.trim() === '')) {
      throw new TypeError('collections must be a list of collection names');
    }
    const now = opts.now === undefined ? new Date() : toDate(opts.now);
    if (!now) throw new TypeError('now must be a Date or a number of milliseconds since 1970');
    const writeSamples = resolveWriteSamples(opts.writeSamples);
    const measure = opts.measureWrite === undefined ? measureWriteLatency : opts.measureWrite;
    if (typeof measure !== 'function') throw new TypeError('measureWrite must be a function');

    const conn = describeConnection(db, now);
    const reads = await readCollections(db, names);
    const collectionErrors = [...reads.collectionErrors];

    let writeLatency = null;
    if (writeSamples > 0 && conn.mode !== 'disconnected') {
      try {
        const timings = await measure(db, { samples: writeSamples });
        writeLatency = statsFromSamples(timings);
      } catch (err) {
        collectionErrors.push({ name: HEALTH_PROBE_COLLECTION, message: redact(err) });
      }
    }

    const status = classifyHealth({
      mode: conn.mode,
      collections: reads.collections,
      collectionErrors,
      writeLatency
    });
    return reply(STATUS_CODES[status], {
      status,
      mode: conn.mode,
      connection: conn.connection,
      collections: reads.collections,
      collectionErrors,
      writeLatency,
      checkedAt: now.toISOString(),
      uptimeSeconds: conn.uptimeSeconds,
      version: DB_HEALTH_VERSION
    });
  } catch (err) {
    try {
      const fn = opts.logger && opts.logger.warn;
      if (typeof fn === 'function') opts.logger.warn(`[dbHealthCheck] check failed: ${redact(err)}`);
    } catch (logErr) {
      // logging must never break the report
    }
    return reply(503, { status: 'down', error: REDACTED });
  }
}

// ------------------------------------------------------------------- route

/**
 * Attaches the health handler to a router-like object: handlers.get(basePath, handler).
 * Works with Express or Node's own routing style (the handler uses res.statusCode, res.setHeader
 * and res.end). Nothing is listened on here; the caller owns the server. Returns the handler.
 */
function registerHealthCheckRoute(handlers, basePath = DEFAULT_ROUTE, options) {
  if (!handlers || typeof handlers.get !== 'function') {
    throw new TypeError('handlers must offer get(path, handler), such as an Express app or router');
  }
  if (typeof basePath !== 'string' || !basePath.startsWith('/')) {
    throw new TypeError('basePath must be a path that starts with /');
  }
  async function databaseHealthHandler(req, res) {
    const { status, body } = await getDatabaseHealth(options);
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  }
  handlers.get(basePath, databaseHealthHandler);
  return databaseHealthHandler;
}

module.exports = {
  DB_HEALTH_VERSION,
  DEFAULT_COLLECTIONS,
  HEALTH_PROBE_COLLECTION,
  WRITE_PROBE_ENV,
  DEGRADED_AVG_WRITE_MS,
  DEFAULT_WRITE_SAMPLES,
  DEFAULT_ROUTE,
  getDatabaseHealth,
  measureWriteLatency,
  statsFromSamples,
  resolveWriteSamples,
  classifyHealth,
  redactText,
  registerHealthCheckRoute
};
