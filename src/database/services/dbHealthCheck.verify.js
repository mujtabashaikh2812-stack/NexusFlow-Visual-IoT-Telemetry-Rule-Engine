'use strict';

/**
 * Quick manual check of the database health exporter: npm run verify:health
 *
 * Connects through the shared database connection (real MongoDB when reachable,
 * otherwise the in-memory fallback), seeds two temporary collections with known
 * document counts, runs getDatabaseHealth() on them, prints each check as PASS or FAIL,
 * prints the full health body as JSON, and then drops everything it created.
 * The real collections are never touched. Connection strings are never printed;
 * only the connection mode is shown.
 */

const { getDatabase } = require('../dbConnection');
const { getDatabaseHealth, HEALTH_PROBE_COLLECTION } = require('./dbHealthCheck');

const RUN = `${process.pid}`;
const COLLECTION_A = `db_health_verify_a_${RUN}`;
const COLLECTION_B = `db_health_verify_b_${RUN}`;
const SEED_A = 3;
const SEED_B = 2;
const CONN_PATTERN = /mongodb(\+srv)?:\/\/(?!<hidden>)/i;

async function main() {
  const conn = getDatabase({ maxRetries: 0, serverSelectionTimeoutMS: 2000 });
  let failed = false;
  let total = 0;
  const check = (ok, label) => {
    total += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
    if (!ok) failed = true;
  };
  try {
    await conn.connect();
    console.log(`connection mode: ${conn.mode}`);

    await conn.collection(COLLECTION_A).insertMany(Array.from({ length: SEED_A }, (_, i) => ({ seq: i })));
    await conn.collection(COLLECTION_B).insertMany(Array.from({ length: SEED_B }, (_, i) => ({ seq: i })));

    const result = await getDatabaseHealth({
      db: conn,
      collections: [COLLECTION_A, COLLECTION_B],
      writeSamples: 5,
      now: new Date()
    });
    const body = result.body;
    console.log(`health: HTTP-style ${result.status}, status ${body.status}`);

    const countA = body.collections.find((c) => c.name === COLLECTION_A);
    const countB = body.collections.find((c) => c.name === COLLECTION_B);
    check(countA && countA.count === SEED_A, `count of seeded collection A is ${SEED_A}`);
    check(countB && countB.count === SEED_B, `count of seeded collection B is ${SEED_B}`);
    check(body.connection && body.connection.state === conn.mode, 'connection state matches the connection mode');
    check(['ok', 'degraded'].includes(body.status) && result.status === 200, 'status is ok or degraded with HTTP-style 200');
    check(body.writeLatency !== null && body.writeLatency.samples === 5, 'write probe ran 5 samples');
    check(
      body.writeLatency !== null && body.writeLatency.minMs <= body.writeLatency.avgMs && body.writeLatency.avgMs <= body.writeLatency.maxMs,
      'write latency min, average and max are in order'
    );
    check(body.collectionErrors.length === 0, 'no collection errors on a healthy connection');
    check(!CONN_PATTERN.test(JSON.stringify(body)), 'health body contains no connection string');
    const probeLeft = await conn.collection(HEALTH_PROBE_COLLECTION).countDocuments({});
    check(probeLeft === 0, 'write probe left no documents behind');

    console.log('health body:');
    console.log(JSON.stringify(body, null, 2));
  } catch (err) {
    failed = true;
    console.log(`FAIL verify stopped: ${String(err && err.message ? err.message : err).split('\n')[0]}`);
  } finally {
    await conn.collection(COLLECTION_A).drop().catch(() => {});
    await conn.collection(COLLECTION_B).drop().catch(() => {});
    await conn.collection(HEALTH_PROBE_COLLECTION).drop().catch(() => {});
    await conn.close();
  }
  console.log(`checks run: ${total}`);
  console.log(failed ? 'RESULT: some checks failed' : 'RESULT: all checks passed');
  process.exitCode = failed ? 1 : 0;
}

main();
