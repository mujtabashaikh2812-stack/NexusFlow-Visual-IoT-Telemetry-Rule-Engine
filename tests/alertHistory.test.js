'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const {
  DEFAULT_COOLDOWN_MS,
  ALERT_COLLECTION,
  ALERT_INDEX,
  COOLDOWN_ENV,
  MAX_TEXT_LENGTH,
  resolveCooldownMs,
  validateAlertPayload,
  buildAlertRecord,
  evaluateCooldown,
  getAlertHistoryStore
} = require('../src/database/services/alertHistory');
const { InMemoryStore } = require('../src/database/inMemoryMock');
const { startRealMongo } = require('./helpers.realMongo');

const T0 = new Date('2026-12-01T10:00:00.000Z');
const MIN = 60000;

const alert = (over = {}) => ({
  ruleId: 'high-temp-alarm',
  deviceId: 'turbine-01',
  channel: 'sms',
  triggerValue: 91.2,
  threshold: 80,
  ...over
});

/** A clock the test can move forward by hand. */
function fakeClock(start) {
  let now = new Date(start.getTime());
  const clock = () => new Date(now.getTime());
  clock.set = (d) => { now = new Date(d.getTime()); };
  clock.advance = (ms) => { now = new Date(now.getTime() + ms); };
  return clock;
}

/** Runs fn with ALERT_COOLDOWN_MS set (or removed when value is undefined), then restores it. */
function withEnv(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, COOLDOWN_ENV);
  const prev = process.env[COOLDOWN_ENV];
  if (value === undefined) delete process.env[COOLDOWN_ENV];
  else process.env[COOLDOWN_ENV] = value;
  try {
    return fn();
  } finally {
    if (had) process.env[COOLDOWN_ENV] = prev;
    else delete process.env[COOLDOWN_ENV];
  }
}

// ------------------------------------------------------------ configuration

test('default window is 5 minutes and the collection name is fixed', () => {
  assert.equal(DEFAULT_COOLDOWN_MS, 300000);
  assert.equal(ALERT_COLLECTION, 'alert_history');
  assert.equal(MAX_TEXT_LENGTH, 64);
});

test('resolveCooldownMs uses the default when nothing is set', () => {
  assert.equal(resolveCooldownMs({}, {}), 300000);
});

test('resolveCooldownMs reads ALERT_COOLDOWN_MS and treats blank as not set', () => {
  assert.equal(resolveCooldownMs({}, { ALERT_COOLDOWN_MS: '120000' }), 120000);
  assert.equal(resolveCooldownMs({}, { ALERT_COOLDOWN_MS: '   ' }), 300000);
  assert.equal(resolveCooldownMs({}, { ALERT_COOLDOWN_MS: '0' }), 0);
});

test('an explicit cooldownMs option wins over the environment', () => {
  assert.equal(resolveCooldownMs({ cooldownMs: 1000 }, { ALERT_COOLDOWN_MS: '120000' }), 1000);
});

test('resolveCooldownMs refuses bad configured values with a clear RangeError', () => {
  assert.throws(() => resolveCooldownMs({}, { ALERT_COOLDOWN_MS: 'five minutes' }), RangeError);
  assert.throws(() => resolveCooldownMs({}, { ALERT_COOLDOWN_MS: '-5' }), /ALERT_COOLDOWN_MS must be a whole number/);
  assert.throws(() => resolveCooldownMs({}, { ALERT_COOLDOWN_MS: '1.5' }), RangeError);
  assert.throws(() => resolveCooldownMs({ cooldownMs: -1 }, {}), /cooldownMs must be a whole number/);
});

test('the real process environment is read when no env object is given', () => {
  withEnv('45000', () => assert.equal(resolveCooldownMs({}), 45000));
  withEnv(undefined, () => assert.equal(resolveCooldownMs({}), DEFAULT_COOLDOWN_MS));
});

test('the index is declared with the key order the cooldown lookup needs', () => {
  assert.equal(ALERT_INDEX.name, 'alert_history_cooldown_lookup');
  assert.deepEqual(Object.keys(ALERT_INDEX.key), ['ruleId', 'deviceId', 'channel', 'dispatchedAt']);
  assert.equal(ALERT_INDEX.key.dispatchedAt, -1);
});

// --------------------------------------------------------------- validation

test('a complete alert payload is accepted and trimmed', () => {
  const r = validateAlertPayload(alert({ ruleId: '  high-temp-alarm  ' }));
  assert.equal(r.error, undefined);
  assert.equal(r.value.ruleId, 'high-temp-alarm');
  assert.equal(r.value.cooldownMs, undefined);
});

test('an optional cooldownMs on the payload is kept', () => {
  assert.equal(validateAlertPayload(alert({ cooldownMs: 0 })).value.cooldownMs, 0);
});

test('bad payloads are rejected with a sentence naming the field', () => {
  const cases = [
    [null, /payload must be an object/],
    ['text', /payload must be an object/],
    [{}, /payload is empty/],
    [alert({ ruleId: undefined }), /ruleId is required/],
    [alert({ ruleId: '   ' }), /ruleId is required/],
    [alert({ deviceId: 42 }), /deviceId is required/],
    [alert({ ruleId: 'x'.repeat(65) }), /ruleId must be at most 64 characters/],
    [alert({ channel: 'pigeon' }), /channel must be one of: sms, webhook, email/],
    [alert({ triggerValue: NaN }), /triggerValue must be a finite number/],
    [alert({ threshold: Infinity }), /threshold must be a finite number/],
    [alert({ triggerValue: '91' }), /triggerValue must be a finite number/],
    [alert({ cooldownMs: -1 }), /cooldownMs must be a whole number/],
    [alert({ cooldownMs: 1.5 }), /cooldownMs must be a whole number/]
  ];
  for (const [input, pattern] of cases) {
    const r = validateAlertPayload(input);
    assert.ok(r.error, `expected an error for ${JSON.stringify(input)}`);
    assert.match(r.error, pattern);
  }
});

// ----------------------------------------------------------------- building

test('buildAlertRecord fills dispatchedAt and the default window', () => {
  const built = buildAlertRecord(alert(), { dispatchedAt: T0, defaultCooldownMs: 90000 });
  assert.equal(built.record.dispatchedAt.getTime(), T0.getTime());
  assert.equal(built.record.cooldownMs, 90000);
  assert.equal(built.record.channel, 'sms');
});

test('buildAlertRecord prefers the payload cooldownMs over the default', () => {
  const built = buildAlertRecord(alert({ cooldownMs: 1000 }), { dispatchedAt: T0, defaultCooldownMs: 90000 });
  assert.equal(built.record.cooldownMs, 1000);
});

test('buildAlertRecord accepts milliseconds for dispatchedAt and refuses an invalid time', () => {
  assert.equal(buildAlertRecord(alert(), { dispatchedAt: T0.getTime() }).record.dispatchedAt.getTime(), T0.getTime());
  assert.match(buildAlertRecord(alert(), { dispatchedAt: new Date('nope') }).error, /dispatchedAt must be a valid time/);
});

test('buildAlertRecord uses the real clock when no dispatchedAt is given', () => {
  const before = Date.now();
  const { record } = buildAlertRecord(alert());
  const after = Date.now();
  assert.ok(record.dispatchedAt.getTime() >= before && record.dispatchedAt.getTime() <= after);
  assert.equal(record.cooldownMs, DEFAULT_COOLDOWN_MS);
});

// ------------------------------------------------------------- cooldown rule

test('evaluateCooldown blocks inside the window and reports what is left', () => {
  const r = evaluateCooldown(T0, 5 * MIN, new Date(T0.getTime() + 2 * MIN));
  assert.equal(r.coolingDown, true);
  assert.equal(r.remainingMs, 3 * MIN);
});

test('evaluateCooldown lets the alert go again exactly one window later', () => {
  const r = evaluateCooldown(T0, 5 * MIN, new Date(T0.getTime() + 5 * MIN));
  assert.deepEqual(r, { coolingDown: false, remainingMs: 0 });
});

test('evaluateCooldown with no earlier dispatch never blocks', () => {
  assert.deepEqual(evaluateCooldown(null, 5 * MIN, T0), { coolingDown: false, remainingMs: 0 });
});

test('a zero window never blocks', () => {
  assert.equal(evaluateCooldown(T0, 0, T0).coolingDown, false);
});

// --------------------------------------------------------------- the store

test('first dispatch is recorded (201), a repeat inside the window is refused (409)', async () => {
  const clock = fakeClock(T0);
  const store = getAlertHistoryStore({ db: new InMemoryStore(), clock, cooldownMs: 5 * MIN });
  const first = await store.recordDispatch(alert());
  assert.equal(first.status, 201);
  assert.equal(first.body.record.dispatchedAt.getTime(), T0.getTime());

  clock.advance(2 * MIN);
  const again = await store.recordDispatch(alert());
  assert.equal(again.status, 409);
  assert.equal(again.body.remainingMs, 3 * MIN);
  assert.equal(again.body.lastDispatchedAt, T0.toISOString());
});

test('the same alert is allowed again once the window has passed', async () => {
  const clock = fakeClock(T0);
  const store = getAlertHistoryStore({ db: new InMemoryStore(), clock, cooldownMs: 5 * MIN });
  assert.equal((await store.recordDispatch(alert())).status, 201);
  clock.advance(5 * MIN);
  assert.equal((await store.recordDispatch(alert())).status, 201);
});

test('other device, rule or channel are not held back by each other', async () => {
  const clock = fakeClock(T0);
  const store = getAlertHistoryStore({ db: new InMemoryStore(), clock, cooldownMs: 5 * MIN });
  assert.equal((await store.recordDispatch(alert())).status, 201);
  assert.equal((await store.recordDispatch(alert({ deviceId: 'turbine-02' }))).status, 201);
  assert.equal((await store.recordDispatch(alert({ ruleId: 'low-pressure' }))).status, 201);
  assert.equal((await store.recordDispatch(alert({ channel: 'webhook' }))).status, 201);
  assert.equal((await store.recordDispatch(alert())).status, 409);
});

test('a zero window records every dispatch', async () => {
  const clock = fakeClock(T0);
  const store = getAlertHistoryStore({ db: new InMemoryStore(), clock, cooldownMs: 0 });
  assert.equal((await store.recordDispatch(alert())).status, 201);
  assert.equal((await store.recordDispatch(alert())).status, 201);
});

test('isCoolingDown reports the state without writing anything', async () => {
  const clock = fakeClock(T0);
  const db = new InMemoryStore();
  const store = getAlertHistoryStore({ db, clock, cooldownMs: 5 * MIN });
  const before = await store.isCoolingDown(alert());
  assert.deepEqual(before.body, { coolingDown: false, lastDispatchedAt: null, remainingMs: 0 });

  await store.recordDispatch(alert());
  clock.advance(MIN);
  const during = await store.isCoolingDown(alert());
  assert.equal(during.status, 200);
  assert.equal(during.body.coolingDown, true);
  assert.equal(during.body.remainingMs, 4 * MIN);

  assert.equal(await db.collection(ALERT_COLLECTION).countDocuments({}), 1);
});

test('isCoolingDown accepts a per-call window and an explicit now', async () => {
  const store = getAlertHistoryStore({ db: new InMemoryStore(), clock: fakeClock(T0), cooldownMs: 5 * MIN });
  await store.recordDispatch(alert());
  const shortWindow = await store.isCoolingDown({ ...alert(), cooldownMs: MIN, now: T0.getTime() + 2 * MIN });
  assert.equal(shortWindow.body.coolingDown, false);
  const longWindow = await store.isCoolingDown({ ...alert(), now: new Date(T0.getTime() + 2 * MIN) });
  assert.equal(longWindow.body.coolingDown, true);
});

test('shouldDispatch answers without recording, so a gate call does not start a window', async () => {
  const clock = fakeClock(T0);
  const db = new InMemoryStore();
  const store = getAlertHistoryStore({ db, clock, cooldownMs: 5 * MIN });
  const gate = await store.shouldDispatch(alert());
  assert.deepEqual(gate.body, { allowed: true, reason: 'no_recent_alert', remainingMs: 0 });
  assert.equal(await db.collection(ALERT_COLLECTION).countDocuments({}), 0);

  await store.recordDispatch(alert());
  const blocked = await store.shouldDispatch(alert());
  assert.deepEqual(blocked.body, { allowed: false, reason: 'cooldown_active', remainingMs: 5 * MIN });
});

test('invalid input gives 400 with the reason, and nothing is written', async () => {
  const db = new InMemoryStore();
  const store = getAlertHistoryStore({ db, clock: fakeClock(T0), cooldownMs: 5 * MIN });
  const bad = await store.recordDispatch(alert({ channel: 'fax' }));
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /channel must be one of/);
  assert.equal((await store.isCoolingDown({ ruleId: 'x' })).status, 400);
  assert.equal((await store.shouldDispatch(null)).status, 400);
  assert.equal(await db.collection(ALERT_COLLECTION).countDocuments({}), 0);
});

test('clearHistory refuses an empty filter and removes only what matches', async () => {
  const db = new InMemoryStore();
  const store = getAlertHistoryStore({ db, clock: fakeClock(T0), cooldownMs: 5 * MIN });
  await store.recordDispatch(alert());
  await store.recordDispatch(alert({ deviceId: 'turbine-02' }));

  const refused = await store.clearHistory({});
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /would wipe the whole alert history/);
  assert.equal(await db.collection(ALERT_COLLECTION).countDocuments({}), 2);

  const done = await store.clearHistory({ deviceId: 'turbine-02' });
  assert.deepEqual(done.body, { deletedCount: 1 });
  assert.equal(await db.collection(ALERT_COLLECTION).countDocuments({}), 1);
});

test('the store creates its lookup index once, on first use', async () => {
  const db = new InMemoryStore();
  const store = getAlertHistoryStore({ db, clock: fakeClock(T0), cooldownMs: 5 * MIN });
  await store.isCoolingDown(alert());
  await store.recordDispatch(alert());
  const indexes = await db.collection(ALERT_COLLECTION).indexes();
  const mine = indexes.filter((i) => i.name === ALERT_INDEX.name);
  assert.equal(mine.length, 1);
});

test('a database that cannot be reached gives 503 and a log line with no credentials', async () => {
  const logged = [];
  const logger = { warn: (m) => logged.push(m) };
  const broken = {
    collection() {
      throw new Error('connect failed for mongodb://app:s3cret@db.example.net:27017/nexus');
    }
  };
  const store = getAlertHistoryStore({ db: broken, clock: fakeClock(T0), cooldownMs: 5 * MIN, logger });
  const rec = await store.recordDispatch(alert());
  assert.equal(rec.status, 503);
  assert.match(rec.body.error, /alert history is unavailable/);
  assert.equal((await store.shouldDispatch(alert())).status, 503);
  assert.equal(logged.length, 2);
  for (const line of logged) {
    assert.ok(!line.includes('s3cret'), 'password must not be logged');
    assert.ok(!line.includes('app:'), 'credentials must not be logged');
  }
});

test('a failed index creation is retried on the next call instead of being cached', async () => {
  let fail = true;
  const inner = new InMemoryStore();
  const flaky = {
    collection(name) {
      const col = inner.collection(name);
      const realCreate = col.createIndex.bind(col);
      col.createIndex = async (...args) => {
        if (fail) throw new Error('not yet');
        return realCreate(...args);
      };
      return col;
    }
  };
  const store = getAlertHistoryStore({ db: flaky, clock: fakeClock(T0), cooldownMs: 5 * MIN });
  assert.equal((await store.recordDispatch(alert())).status, 503);
  fail = false;
  assert.equal((await store.recordDispatch(alert())).status, 201);
});

test('a store reads the environment window when no cooldownMs option is given', () => {
  withEnv('60000', () => {
    const store = getAlertHistoryStore({ db: new InMemoryStore() });
    assert.equal(store.cooldownMs, 60000);
  });
});

test('a bad collectionName or clock is refused when the store is built', () => {
  assert.throws(() => getAlertHistoryStore({ collectionName: '  ' }), TypeError);
  assert.throws(() => getAlertHistoryStore({ clock: 'now' }), TypeError);
});

// --------------------------------------------------------- real MongoDB

test('real MongoDB: the index exists, a dispatch round-trips, and the window holds', async (t) => {
  const started = await startRealMongo();
  if (started.skip) return t.skip(started.skip);
  const { server } = started;
  const conn = mongoose.createConnection(server.getUri('nexusflow_alert_test'));
  try {
    await conn.asPromise();
    const db = conn.db;
    const clock = fakeClock(T0);
    const store = getAlertHistoryStore({ db, clock, cooldownMs: 5 * MIN, collectionName: 'alert_history_test' });

    assert.equal((await store.recordDispatch(alert())).status, 201);
    clock.advance(MIN);
    const repeat = await store.recordDispatch(alert());
    assert.equal(repeat.status, 409);
    assert.equal(repeat.body.remainingMs, 4 * MIN);
    assert.equal((await store.shouldDispatch(alert())).body.allowed, false);

    clock.advance(4 * MIN);
    assert.equal((await store.recordDispatch(alert())).status, 201);

    const indexes = await db.collection('alert_history_test').indexes();
    const lookup = indexes.find((i) => i.name === ALERT_INDEX.name);
    assert.ok(lookup, 'lookup index is present');
    assert.deepEqual(Object.keys(lookup.key), ['ruleId', 'deviceId', 'channel', 'dispatchedAt']);

    const removed = await store.clearHistory({ ruleId: 'high-temp-alarm' });
    assert.equal(removed.body.deletedCount, 2);
  } finally {
    await conn.close().catch(() => {});
    await server.stop().catch(() => {});
  }
});
