'use strict';

/**
 * Quick manual check of the alert cooldown store: npm run verify:alerts
 *
 * Connects through the shared database connection (real MongoDB when reachable,
 * otherwise the in-memory fallback), runs one short scenario on a temporary
 * collection, prints each step, and drops the temporary collection at the end.
 * The real alert_history collection is never touched. Connection strings are
 * never printed; only the connection mode is shown.
 */

const { getDatabase } = require('../dbConnection');
const { getAlertHistoryStore } = require('./alertHistory');

const MIN = 60000;
const COLLECTION = `alert_history_verify_${process.pid}`;

function fakeClock(start) {
  let now = new Date(start.getTime());
  const clock = () => new Date(now.getTime());
  clock.advance = (ms) => { now = new Date(now.getTime() + ms); };
  return clock;
}

function show(step, result) {
  console.log(`${step}: HTTP-style ${result.status} ${JSON.stringify(result.body)}`);
}

async function main() {
  const conn = getDatabase({ maxRetries: 0, serverSelectionTimeoutMS: 2000 });
  let failed = false;
  try {
    await conn.connect();
    console.log(`connection mode: ${conn.mode}`);

    const clock = fakeClock(new Date('2026-12-01T10:00:00.000Z'));
    const store = getAlertHistoryStore({
      db: conn,
      clock,
      cooldownMs: 5 * MIN,
      collectionName: COLLECTION,
      logger: { warn: (m) => console.log(m) }
    });
    console.log(`cooldown window: ${store.cooldownMs} ms`);

    const alert = { ruleId: 'high-temp-alarm', deviceId: 'turbine-01', channel: 'sms', triggerValue: 91.2, threshold: 80 };

    const gate1 = await store.shouldDispatch(alert);
    show('1. gate before any alert', gate1);
    const rec1 = await store.recordDispatch(alert);
    show('2. record first alert', rec1);
    clock.advance(2 * MIN);
    const rec2 = await store.recordDispatch(alert);
    show('3. same alert 2 minutes later', rec2);
    const gate2 = await store.shouldDispatch(alert);
    show('4. gate during window', gate2);
    clock.advance(3 * MIN);
    const rec3 = await store.recordDispatch(alert);
    show('5. same alert 5 minutes after the first', rec3);
    const bad = await store.recordDispatch({ ...alert, channel: 'fax' });
    show('6. bad channel', bad);

    const checks = [
      [gate1.status === 200 && gate1.body.allowed === true, 'gate allows the first alert'],
      [rec1.status === 201, 'first alert is recorded'],
      [rec2.status === 409, 'repeat inside the window is refused'],
      [gate2.body.allowed === false, 'gate blocks during the window'],
      [rec3.status === 201, 'alert is allowed again after the window'],
      [bad.status === 400, 'bad input is refused']
    ];
    for (const [ok, label] of checks) {
      console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
      if (!ok) failed = true;
    }

    const cleared = await store.clearHistory({ deviceId: 'turbine-01' });
    show('7. clean up the temporary records', cleared);
  } catch (err) {
    console.log(`FAIL verify stopped: ${String(err && err.message).split('\n')[0]}`);
    failed = true;
  } finally {
    try {
      const col = conn.collection(COLLECTION);
      await col.drop().catch(() => {});
    } catch (e) {
      // the connection may not have come up; nothing to drop
    }
    await conn.close().catch(() => {});
  }
  console.log(failed ? 'RESULT: some checks failed' : 'RESULT: all checks passed');
  process.exitCode = failed ? 1 : 0;
}

main();
