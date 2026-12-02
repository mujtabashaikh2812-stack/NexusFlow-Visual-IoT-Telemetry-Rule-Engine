'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_TTL_MS,
  MAX_TTL_MS,
  createQueryCache,
  createCachedQueries
} = require('../src/database/services/queryCache');
const { COLLECTION_NAME: TELEMETRY, buildTelemetryDocument } = require('../src/database/models/TelemetryPoint');
const { COLLECTION_NAME: AUDIT, buildRuleAuditLog } = require('../src/database/models/RuleAuditLog');
const { InMemoryStore } = require('../src/database/inMemoryMock');

const NOW = new Date('2026-11-23T12:00:00.000Z');

/** A clock the test moves by hand. */
function fakeClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    }
  };
}

/** Wraps a collection and counts reads, to prove a cached answer never reaches the database. */
function spyCollection(col) {
  const spy = { finds: 0, aggregates: 0 };
  spy.collection = {
    find: (filter) => {
      spy.finds++;
      return col.find(filter);
    }
  };
  // the in-memory store has no aggregate(): the offline JavaScript path reads with find() instead
  if (typeof col.aggregate === 'function') {
    spy.collection.aggregate = (pipeline, options) => {
      spy.aggregates++;
      return col.aggregate(pipeline, options);
    };
  }
  spy.reads = () => spy.finds + spy.aggregates;
  return spy;
}

const reading = (deviceId, sensorType, secondsAgo, value, unit) =>
  buildTelemetryDocument({
    timestamp: new Date(NOW.getTime() - secondsAgo * 1000),
    metadata: { deviceId, sensorType },
    value,
    ...(unit === undefined ? {} : { unit })
  });

async function seededTelemetry() {
  const col = new InMemoryStore().collection(TELEMETRY);
  await col.insertMany([
    reading('pump-01', 'pressure', 400, 1, 'bar'),
    reading('pump-01', 'pressure', 120, 3, 'bar'),
    reading('pump-01', 'pressure', 0, 4, 'bar'),
    reading('pump-02', 'pressure', 60, 9, 'bar'),
    reading('pump-01', 'temperature', 30, 70, 'C'),
    reading('pump-01', 'temperature', 20, 90, 'C')
  ]);
  return col;
}

async function seededAudit() {
  const col = new InMemoryStore().collection(AUDIT);
  const trig = (deviceId, iso) =>
    buildRuleAuditLog({ ruleId: 'rule-overheat', deviceId, triggerValue: 91, threshold: 80, latencyMs: 12, timestamp: new Date(iso) });
  await col.insertMany([
    trig('pump-01', '2026-11-23T09:00:00.000Z'),
    trig('pump-02', '2026-11-23T10:00:00.000Z'),
    trig('pump-01', '2026-11-22T10:00:00.000Z')
  ]);
  return col;
}

// ---------------------------------------------------------------- the defaults

test('defaults are a 100-entry cache with a 5-second time to live', () => {
  assert.equal(DEFAULT_MAX_ENTRIES, 100);
  assert.equal(DEFAULT_TTL_MS, 5000);
  const stats = createQueryCache().stats();
  assert.equal(stats.maxEntries, 100);
  assert.equal(stats.ttlMs, 5000);
  assert.equal(stats.entries, 0);
});

test('bad settings are refused when the cache is made', () => {
  assert.throws(() => createQueryCache({ maxEntries: 0 }), RangeError);
  assert.throws(() => createQueryCache({ maxEntries: 2.5 }), RangeError);
  assert.throws(() => createQueryCache({ maxEntries: 10001 }), RangeError);
  assert.throws(() => createQueryCache({ ttlMs: 0 }), RangeError);
  assert.throws(() => createQueryCache({ ttlMs: -5 }), RangeError);
  assert.throws(() => createQueryCache({ ttlMs: MAX_TTL_MS + 1 }), RangeError);
  assert.throws(() => createQueryCache({ clock: 'now' }), TypeError);
});

test('keys must be non-empty text', () => {
  const cache = createQueryCache();
  assert.throws(() => cache.get(''), TypeError);
  assert.throws(() => cache.set(42, 'x'), TypeError);
  assert.throws(() => cache.getOrLoad('k', 'not a function'), TypeError);
});

// ---------------------------------------------------------------- least recently used

test('when full, the least recently used entry is the one dropped', () => {
  const cache = createQueryCache({ maxEntries: 2, clock: fakeClock().now });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // a is now the most recently used
  cache.set('c', 3); // b is the oldest, so it goes
  assert.equal(cache.has('b'), false);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);
  const stats = cache.stats();
  assert.equal(stats.evictions, 1);
  assert.equal(stats.entries, 2);
});

test('overwriting a key does not count as a new entry', () => {
  const cache = createQueryCache({ maxEntries: 2, clock: fakeClock().now });
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('a', 10);
  assert.equal(cache.stats().evictions, 0);
  assert.equal(cache.get('a'), 10);
  assert.equal(cache.get('b'), 2);
});

// ---------------------------------------------------------------- time to live

test('an entry lives for the time to live and counts as expired at that moment', () => {
  const clock = fakeClock(1000);
  const cache = createQueryCache({ ttlMs: 5000, clock: clock.now });
  cache.set('k', 'v');
  clock.advance(4999);
  assert.equal(cache.get('k'), 'v');
  clock.advance(1); // now exactly 5000 ms after it was stored
  assert.equal(cache.get('k'), undefined);
  assert.equal(cache.has('k'), false);
  const stats = cache.stats();
  assert.equal(stats.expirations, 1);
  assert.equal(stats.entries, 0);
});

test('prune drops expired entries and keeps the live ones', () => {
  const clock = fakeClock();
  const cache = createQueryCache({ ttlMs: 5000, clock: clock.now });
  cache.set('old', 1);
  clock.advance(3000);
  cache.set('new', 2);
  clock.advance(3000); // old is 6 s old, new is 3 s old
  assert.equal(cache.prune(), 1);
  assert.equal(cache.has('new'), true);
  assert.equal(cache.stats().entries, 1);
});

// ---------------------------------------------------------------- copies

test('changing a value after it was read or stored does not change the cache', () => {
  const cache = createQueryCache({ clock: fakeClock().now });
  const original = { rows: [{ deviceId: 'pump-01', peakAt: new Date('2026-11-23T10:00:00.000Z') }] };
  cache.set('k', original);
  original.rows[0].deviceId = 'changed';
  const first = cache.get('k');
  assert.equal(first.rows[0].deviceId, 'pump-01');
  first.rows[0].deviceId = 'also changed';
  first.rows[0].peakAt.setTime(0);
  const second = cache.get('k');
  assert.equal(second.rows[0].deviceId, 'pump-01');
  assert.equal(second.rows[0].peakAt.getTime(), new Date('2026-11-23T10:00:00.000Z').getTime());
});

// ---------------------------------------------------------------- getOrLoad

test('getOrLoad runs the loader once while the entry is fresh', async () => {
  const clock = fakeClock();
  const cache = createQueryCache({ ttlMs: 5000, clock: clock.now });
  let calls = 0;
  const loader = async () => {
    calls++;
    return { breaches: calls };
  };
  assert.deepEqual(await cache.getOrLoad('overview', loader), { breaches: 1 });
  clock.advance(2000);
  assert.deepEqual(await cache.getOrLoad('overview', loader), { breaches: 1 });
  assert.equal(calls, 1);
  clock.advance(3000); // the entry is now 5 s old: reload
  assert.deepEqual(await cache.getOrLoad('overview', loader), { breaches: 2 });
  assert.equal(calls, 2);
  const stats = cache.stats();
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 2);
});

test('callers that ask for the same key at the same time share one loader call', async () => {
  const cache = createQueryCache({ clock: fakeClock().now });
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const loader = async () => {
    calls++;
    await gate;
    return ['row'];
  };
  const a = cache.getOrLoad('k', loader);
  const b = cache.getOrLoad('k', loader);
  const c = cache.getOrLoad('k', loader);
  release();
  const results = await Promise.all([a, b, c]);
  assert.equal(calls, 1);
  assert.deepEqual(results, [['row'], ['row'], ['row']]);
  // each caller gets its own copy
  results[0].push('mine');
  assert.deepEqual(results[1], ['row']);
  assert.equal(cache.stats().coalesced, 2);
});

test('a loader that fails is not cached, so the next call tries again', async () => {
  const cache = createQueryCache({ clock: fakeClock().now });
  let calls = 0;
  const loader = async () => {
    calls++;
    if (calls === 1) throw new Error('database is reconnecting; try again shortly');
    return 'ok';
  };
  await assert.rejects(cache.getOrLoad('k', loader), /reconnecting/);
  assert.equal(cache.has('k'), false);
  assert.equal(await cache.getOrLoad('k', loader), 'ok');
  assert.equal(calls, 2);
});

test('a loader that throws synchronously is reported as a rejection', async () => {
  const cache = createQueryCache({ clock: fakeClock().now });
  await assert.rejects(
    cache.getOrLoad('k', () => {
      throw new TypeError('bad input');
    }),
    TypeError
  );
  assert.equal(cache.stats().entries, 0);
});

test('clear empties the cache, and a load still running is not stored afterwards', async () => {
  const cache = createQueryCache({ clock: fakeClock().now });
  cache.set('old', 1);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const running = cache.getOrLoad('slow', async () => {
    await gate;
    return 'late';
  });
  cache.clear();
  assert.equal(cache.stats().entries, 0);
  release();
  assert.equal(await running, 'late');
  assert.equal(cache.has('slow'), false);
  assert.equal(cache.get('old'), undefined);
});

// ---------------------------------------------------------------- dashboard queries

test('repeated recent-reading requests within 5 seconds read the database once', async () => {
  const clock = fakeClock(NOW.getTime());
  const spy = spyCollection(await seededTelemetry());
  const service = createCachedQueries(spy.collection, { clock: clock.now });
  const first = await service.getRecentReadings('pump-01', 'pressure', 5, { now: NOW });
  const again = await service.getRecentReadings('pump-01', 'pressure', 5, { now: NOW });
  assert.deepEqual(again, first);
  assert.deepEqual(
    first.map((r) => r.value),
    [3, 4]
  );
  assert.equal(spy.finds, 1);
  clock.advance(5000);
  await service.getRecentReadings('pump-01', 'pressure', 5, { now: NOW });
  assert.equal(spy.finds, 2);
});

test('different devices, sensors or windows are separate entries', async () => {
  const spy = spyCollection(await seededTelemetry());
  const service = createCachedQueries(spy.collection, { clock: fakeClock().now });
  await service.getRecentReadings('pump-01', 'pressure', 5, { now: NOW });
  await service.getRecentReadings('pump-02', 'pressure', 5, { now: NOW });
  await service.getRecentReadings('pump-01', 'temperature', 5, { now: NOW });
  await service.getRecentReadings('pump-01', 'pressure', 1, { now: NOW });
  assert.equal(spy.finds, 4);
  assert.equal(service.cache.stats().entries, 4);
});

test('the same options in a different key order share one entry', async () => {
  const spy = spyCollection(await seededTelemetry());
  const service = createCachedQueries(spy.collection, { clock: fakeClock().now });
  await service.getRecentReadings('pump-01', 'pressure', 5, { now: NOW, limit: 10 });
  await service.getRecentReadings('pump-01', 'pressure', 5, { limit: 10, now: NOW });
  assert.equal(spy.finds, 1);
});

test('anomaly overview queries are answered from the cache on repeat calls', async () => {
  const clock = fakeClock(NOW.getTime());
  const telemetry = spyCollection(await seededTelemetry());
  const audit = spyCollection(await seededAudit());
  // one target that answers for both collections, as a connection would
  const target = {
    collection: (name) => (name === AUDIT ? audit.collection : telemetry.collection)
  };
  const service = createCachedQueries(target, { clock: clock.now });

  const breaches = await service.getDailyBreaches({ days: 2, now: NOW });
  assert.deepEqual(breaches, [
    { day: '2026-11-22', breaches: 1, devices: 1 },
    { day: '2026-11-23', breaches: 2, devices: 2 }
  ]);
  await service.getDailyBreaches({ days: 2, now: NOW });
  assert.equal(audit.reads(), 1);

  // only pump-01's two temperature readings (90 and 70 C) are in the window for the peak list
  const peaks = await service.getPeakTemperatures({ days: 2, now: NOW });
  await service.getPeakTemperatures({ days: 2, now: NOW });
  assert.deepEqual(peaks, [
    { day: '2026-11-23', deviceId: 'pump-01', peak: 90, peakAt: new Date(NOW.getTime() - 20000), readings: 2 }
  ]);
  assert.equal(telemetry.reads(), 1);

  // pump-01 temperature swings 70 to 90 (population deviation 10), the most of any series with 2+ readings
  const volatile = await service.getMostVolatileDevices({ days: 2, now: NOW, limit: 3 });
  await service.getMostVolatileDevices({ days: 2, now: NOW, limit: 3 });
  assert.equal(volatile[0].deviceId, 'pump-01');
  assert.equal(volatile[0].sensorType, 'temperature');
  assert.equal(volatile[0].stdDev, 10);
  assert.equal(telemetry.reads(), 2);

  const stats = service.cache.stats();
  assert.equal(stats.hits, 3);
  assert.equal(stats.misses, 3);
});

test('a refused request is not cached, and the database layer still refuses it', async () => {
  const spy = spyCollection(await seededTelemetry());
  const service = createCachedQueries(spy.collection, { clock: fakeClock().now });
  await assert.rejects(service.getRecentReadings('bad id!', 'pressure', 5, { now: NOW }), TypeError);
  await assert.rejects(service.getRecentReadings('bad id!', 'pressure', 5, { now: NOW }), TypeError);
  assert.equal(spy.finds, 0);
  assert.equal(service.cache.stats().entries, 0);
});

test('a request with an operator object is refused and never reaches the database', async () => {
  const spy = spyCollection(await seededTelemetry());
  const service = createCachedQueries(spy.collection, { clock: fakeClock().now });
  await assert.rejects(service.getRecentReadings({ $ne: null }, 'pressure', 5, { now: NOW }), TypeError);
  assert.equal(spy.finds, 0);
});

test('a cache without a target is refused', () => {
  assert.throws(() => createCachedQueries(undefined), TypeError);
});
