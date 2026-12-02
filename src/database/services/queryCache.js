'use strict';

/**
 * In-memory LRU cache for repeated dashboard overview queries (Day 16), so a
 * dashboard that reloads the same numbers every few seconds does not hit the
 * database disk each time.
 *
 *   createQueryCache({ maxEntries = 100, ttlMs = 5000, clock })
 *     -> { get, set, has, delete, clear, getOrLoad, prune, stats }
 *
 *   createCachedQueries(target, { maxEntries, ttlMs, clock })
 *     -> { getRecentReadings, getDailyBreaches, getPeakTemperatures,
 *          getMostVolatileDevices, cache }
 *
 *  - Least recently used: when the cache is full, the entry that was read or
 *    written longest ago is dropped first. maxEntries is a whole number from 1
 *    to 10000 (default 100).
 *  - Each entry lives for ttlMs (default 5000, i.e. 5 seconds) after it was
 *    stored. At exactly ttlMs it counts as expired. Expired entries are dropped
 *    when they are next read, or by prune(). There are no timers, so loading
 *    this file or creating a cache never keeps a process alive.
 *  - getOrLoad(key, loader) returns the cached value, or runs loader once and
 *    stores its result. Callers that ask for the same key while the loader is
 *    still running share that one call (so a burst of identical dashboard
 *    requests costs one database read). A loader that fails is not cached, so
 *    the next request tries again.
 *  - Values are copied on the way in and on the way out (Dates and plain
 *    objects and arrays), so a caller changing its result cannot change what
 *    the cache holds. Other objects are shared as they are.
 *  - createCachedQueries wraps the three anomaly functions (Day 15) and
 *    getRecentReadings (Day 13) with the same checks and results as the
 *    originals. The cache key is the function name plus its arguments, so a
 *    different device, window or time range is a different entry. Bad input is
 *    refused by the original function, and a refusal is never cached. Arguments
 *    the cache cannot key are passed straight through to the database layer.
 *  - clock is a function returning milliseconds (default Date.now). It exists so
 *    tests can move time forward without waiting.
 *
 * Nothing here talks to the network. The cache only reads and writes memory.
 */

const queryService = require('./queryService');
const anomalyStats = require('../aggregations/anomalyStats');

const DEFAULT_MAX_ENTRIES = 100;
const MAX_ENTRIES_LIMIT = 10000;
const DEFAULT_TTL_MS = 5000;
const MAX_TTL_MS = 3600000; // one hour: this cache is for short-lived dashboard reloads
const MISS = Symbol('miss');

function checkMaxEntries(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.floor(value) !== value || value < 1 || value > MAX_ENTRIES_LIMIT) {
    throw new RangeError(`maxEntries must be a whole number from 1 to ${MAX_ENTRIES_LIMIT} (got ${String(value)})`);
  }
  return value;
}

function checkTtl(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_TTL_MS) {
    throw new RangeError(`ttlMs must be a number above 0 and at most ${MAX_TTL_MS} (got ${String(value)})`);
  }
  return value;
}

function checkClock(value) {
  if (typeof value !== 'function') throw new TypeError('clock must be a function returning milliseconds');
  return value;
}

function checkKey(key) {
  if (typeof key !== 'string' || key.length === 0) throw new TypeError('cache key must be a non-empty string');
  return key;
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Copies Dates, arrays and plain objects; anything else is returned as it is. */
function copy(value) {
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(copy);
  if (isPlainObject(value)) {
    const out = {};
    for (const k of Object.keys(value)) out[k] = copy(value[k]);
    return out;
  }
  return value;
}

/** A stable text form of plain arguments: object keys sorted, Dates by their time. Throws for anything else. */
function keyPart(value) {
  if (value === undefined) return '{"$undefined":true}';
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('cannot key a non-finite number');
    return JSON.stringify(value);
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError('cannot key an invalid date');
    return `{"$date":${JSON.stringify(value.toISOString())}}`;
  }
  if (Array.isArray(value)) return `[${value.map(keyPart).join(',')}]`;
  if (isPlainObject(value)) {
    const parts = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${keyPart(value[k])}`);
    return `{${parts.join(',')}}`;
  }
  throw new TypeError('cannot build a cache key from this value');
}

/** Drops trailing undefined arguments, so f(a) and f(a, undefined) share one entry. */
function trimArgs(args) {
  const out = args.slice();
  while (out.length > 0 && out[out.length - 1] === undefined) out.pop();
  return out;
}

// ---------------------------------------------------------------- the cache

/** A least-recently-used, time-limited cache. Returns the same methods as described in the header. */
function createQueryCache(options = {}) {
  const opts = options || {};
  const maxEntries = checkMaxEntries(opts.maxEntries === undefined ? DEFAULT_MAX_ENTRIES : opts.maxEntries);
  const ttlMs = checkTtl(opts.ttlMs === undefined ? DEFAULT_TTL_MS : opts.ttlMs);
  const clock = opts.clock === undefined ? () => Date.now() : checkClock(opts.clock);

  // Map keeps insertion order, so the first key is always the least recently used.
  const entries = new Map(); // key -> { value, expiresAt }
  const inflight = new Map(); // key -> promise of a loader still running
  const counters = { hits: 0, misses: 0, coalesced: 0, evictions: 0, expirations: 0 };
  let generation = 0; // bumped by clear(), so a load that started earlier does not store its result

  /** The live entry for key (refreshed to most recently used), or MISS. Drops it if it has expired. */
  function lookup(key) {
    const entry = entries.get(key);
    if (entry === undefined) return MISS;
    if (clock() >= entry.expiresAt) {
      entries.delete(key);
      counters.expirations++;
      return MISS;
    }
    entries.delete(key);
    entries.set(key, entry);
    return entry;
  }

  function store(key, value) {
    entries.delete(key);
    entries.set(key, { value: copy(value), expiresAt: clock() + ttlMs });
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
      counters.evictions++;
    }
  }

  function get(key) {
    checkKey(key);
    const entry = lookup(key);
    if (entry === MISS) {
      counters.misses++;
      return undefined;
    }
    counters.hits++;
    return copy(entry.value);
  }

  function set(key, value) {
    checkKey(key);
    store(key, value);
  }

  /** True when key holds a live entry. Does not change the counters or the order. */
  function has(key) {
    checkKey(key);
    const entry = entries.get(key);
    return entry !== undefined && clock() < entry.expiresAt;
  }

  function remove(key) {
    checkKey(key);
    return entries.delete(key);
  }

  /** Empties the cache. Loads still running are not stored when they finish. */
  function clear() {
    entries.clear();
    inflight.clear();
    generation++;
  }

  /** Drops every expired entry now. Returns how many were removed. */
  function prune() {
    const now = clock();
    let removed = 0;
    for (const [key, entry] of entries) {
      if (now >= entry.expiresAt) {
        entries.delete(key);
        removed++;
      }
    }
    counters.expirations += removed;
    return removed;
  }

  /**
   * The cached value for key, or the result of loader() (run once, even for
   * several callers at the same time). Rejects with whatever loader rejects with.
   */
  function getOrLoad(key, loader) {
    checkKey(key);
    if (typeof loader !== 'function') throw new TypeError('getOrLoad needs a loader function');
    const entry = lookup(key);
    if (entry !== MISS) {
      counters.hits++;
      return Promise.resolve(copy(entry.value));
    }
    const running = inflight.get(key);
    if (running) {
      counters.coalesced++;
      return running.then(copy);
    }
    counters.misses++;
    const gen = generation;
    const pending = Promise.resolve()
      .then(() => loader())
      .then((value) => {
        if (gen === generation) store(key, value);
        return copy(value);
      })
      .finally(() => {
        if (inflight.get(key) === pending) inflight.delete(key);
      });
    inflight.set(key, pending);
    return pending;
  }

  function stats() {
    return {
      ...counters,
      entries: entries.size,
      maxEntries,
      ttlMs
    };
  }

  return { get, set, has, delete: remove, clear, getOrLoad, prune, stats };
}

// ---------------------------------------------------------------- cached dashboard queries

/**
 * Wraps the dashboard queries with a shared cache. target is the same as for
 * the functions it wraps (a connection, or a collection, or a function that
 * returns one).
 */
function createCachedQueries(target, options = {}) {
  if (!target) throw new TypeError('cached queries need a collection or a database connection');
  const cache = createQueryCache(options);

  const cached = (name, run) => (...args) => {
    const trimmed = trimArgs(args);
    let key;
    try {
      key = `${name}:${keyPart(trimmed)}`;
    } catch (err) {
      return run(trimmed); // not cacheable: let the database layer validate and answer it
    }
    return cache.getOrLoad(key, () => run(trimmed));
  };

  return {
    cache,
    getRecentReadings: cached('getRecentReadings', (a) =>
      queryService.getRecentReadings(target, a[0], a[1], a[2], a[3])
    ),
    getDailyBreaches: cached('getDailyBreaches', (a) => anomalyStats.getDailyBreaches(target, a[0])),
    getPeakTemperatures: cached('getPeakTemperatures', (a) => anomalyStats.getPeakTemperatures(target, a[0])),
    getMostVolatileDevices: cached('getMostVolatileDevices', (a) => anomalyStats.getMostVolatileDevices(target, a[0]))
  };
}

module.exports = {
  DEFAULT_MAX_ENTRIES,
  MAX_ENTRIES_LIMIT,
  DEFAULT_TTL_MS,
  MAX_TTL_MS,
  createQueryCache,
  createCachedQueries
};
