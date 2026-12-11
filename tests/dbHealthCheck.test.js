'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { InMemoryStore } = require('../src/database/inMemoryMock');
const { DatabaseConnection } = require('../src/database/dbConnection');
const {
  DB_HEALTH_VERSION,
  DEFAULT_COLLECTIONS,
  HEALTH_PROBE_COLLECTION,
  DEGRADED_AVG_WRITE_MS,
  getDatabaseHealth,
  measureWriteLatency,
  statsFromSamples,
  resolveWriteSamples,
  registerHealthCheckRoute
} = require('../src/database/services/dbHealthCheck');
const { startRealMongo } = require('./helpers.realMongo');

const FIXED_NOW = new Date('2026-12-11T10:00:00.000Z');
const CONN_PATTERN = /mongodb(\+srv)?:\/\/(?!<hidden>)/i;

function withEnv(overrides, work) {
  const saved = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = () => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  return Promise.resolve()
    .then(work)
    .finally(restore);
}

/** A database whose every collection read throws, like a dead connection. */
function brokenDb(message) {
  return {
    collection() {
      return {
        countDocuments: async () => {
          throw new Error(message);
        },
        insertOne: async () => {
          throw new Error(message);
        },
        deleteMany: async () => {
          throw new Error(message);
        }
      };
    }
  };
}

/** Wraps a store so that one named collection fails on read. */
function storeWithFailingCollection(store, failingName) {
  return {
    collection(name) {
      if (name === failingName) {
        return {
          countDocuments: async () => {
            throw new Error('read failed for this collection only');
          },
          insertOne: (doc) => store.collection(name).insertOne(doc),
          deleteMany: (filter) => store.collection(name).deleteMany(filter)
        };
      }
      return store.collection(name);
    }
  };
}

// Same checks, run once against the in-memory store and once against a real mongod.
const backends = [
  {
    label: 'in-memory store',
    async open() {
      return { db: new InMemoryStore(), async reset() {}, async close() {} };
    }
  }
];

let realState = null;
backends.push({
  label: 'real mongod',
  async open() {
    if (!realState) {
      const started = await startRealMongo();
      if (started.skip) {
        realState = { skip: started.skip };
      } else {
        const conn = mongoose.createConnection(started.server.getUri('nexusflow_health_test'));
        await conn.asPromise();
        realState = { server: started.server, conn };
      }
    }
    if (realState.skip) return { skip: realState.skip };
    const { conn } = realState;
    return {
      db: conn.db,
      async reset() {
        await conn.db.dropDatabase().catch(() => {});
      },
      async close() {}
    };
  },
  async shutdown() {
    if (realState && realState.conn) {
      await realState.conn.close().catch(() => {});
      await realState.server.stop().catch(() => {});
    }
  }
});

describe('pure helpers', () => {
  it('statsFromSamples([1,2,3,4,5]) gives min 1, max 5, avg 3, p95 5', () => {
    const stats = statsFromSamples([1, 2, 3, 4, 5]);
    assert.equal(stats.samples, 5);
    assert.equal(stats.minMs, 1);
    assert.equal(stats.maxMs, 5);
    assert.equal(stats.avgMs, 3);
    assert.equal(stats.p95Ms, 5);
  });

  it('statsFromSamples on an empty array gives nulls and never NaN', () => {
    const stats = statsFromSamples([]);
    assert.deepEqual(stats, { samples: 0, minMs: null, avgMs: null, p95Ms: null, maxMs: null });
    assert.equal(JSON.stringify(stats).includes('NaN'), false);
  });

  it('statsFromSamples does not reorder the caller array and rounds to one decimal', () => {
    const input = [9, 1, 4.04, 2];
    const stats = statsFromSamples(input);
    assert.deepEqual(input, [9, 1, 4.04, 2]);
    assert.equal(stats.minMs, 1);
    assert.equal(stats.maxMs, 9);
    assert.equal(stats.avgMs, 4);
    assert.equal(stats.p95Ms, 9);
  });

  it('resolveWriteSamples defaults to 5 and reads DB_HEALTH_WRITE_SAMPLES', async () => {
    assert.equal(resolveWriteSamples(undefined, {}), 5);
    assert.equal(resolveWriteSamples(undefined, { DB_HEALTH_WRITE_SAMPLES: '7' }), 7);
    assert.equal(resolveWriteSamples(2, { DB_HEALTH_WRITE_SAMPLES: '7' }), 2);
    assert.throws(() => resolveWriteSamples(undefined, { DB_HEALTH_WRITE_SAMPLES: 'lots' }), RangeError);
  });
});

describe('registerHealthCheckRoute', () => {
  it('registers one GET handler on the default path and writes JSON with the status code', async () => {
    const routes = [];
    const app = { get: (route, handler) => routes.push({ route, handler }) };
    const store = new InMemoryStore();
    const handler = registerHealthCheckRoute(app, undefined, {
      db: store,
      collections: ['devices'],
      writeSamples: 0,
      now: FIXED_NOW
    });
    assert.equal(routes.length, 1);
    assert.equal(routes[0].route, '/api/health/database');
    assert.equal(routes[0].handler, handler);

    const res = {
      statusCode: 0,
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      end(text) { this.payload = text; }
    };
    await handler({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.payload).status, 'ok');
  });

  it('rejects a router that has no get method', () => {
    assert.throws(() => registerHealthCheckRoute({}), TypeError);
  });

  it('the module does not import express or call listen', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'database', 'services', 'dbHealthCheck.js'),
      'utf8'
    );
    assert.equal(/require\(['"]express['"]\)/.test(source), false);
    assert.equal(/\.listen\(/.test(source), false);
  });
});

for (const backend of backends) {
  describe(`getDatabaseHealth on ${backend.label}`, () => {
    let session = null;

    after(async () => {
      if (session) await session.close();
      if (backend.shutdown) await backend.shutdown();
    });

    async function fresh(t) {
      const opened = await backend.open();
      if (opened.skip) {
        t.skip(opened.skip);
        return null;
      }
      session = opened;
      await opened.reset();
      return opened.db;
    }

    it('counts match the inserted documents', async (t) => {
      const db = await fresh(t);
      if (!db) return;
      await db.collection('telemetry_points').insertMany([{ a: 1 }, { a: 2 }, { a: 3 }]);
      await db.collection('devices').insertOne({ deviceId: 'd1' });
      const result = await getDatabaseHealth({
        db,
        collections: ['telemetry_points', 'devices', 'rule_definitions'],
        writeSamples: 0,
        now: FIXED_NOW
      });
      assert.deepEqual(result.body.collections, [
        { name: 'telemetry_points', count: 3 },
        { name: 'devices', count: 1 },
        { name: 'rule_definitions', count: 0 }
      ]);
    });

    it('deterministic write latency from an injected measure gives the expected avgMs', async (t) => {
      const db = await fresh(t);
      if (!db) return;
      const slow = await getDatabaseHealth({
        db,
        collections: ['devices'],
        writeSamples: 2,
        now: FIXED_NOW,
        measureWrite: async () => [60, 70]
      });
      assert.equal(slow.body.writeLatency.avgMs, 65);
      assert.equal(slow.body.writeLatency.minMs, 60);
      assert.equal(slow.body.writeLatency.maxMs, 70);
      assert.equal(slow.body.status, 'degraded');
      assert.equal(slow.status, 200);
      assert.ok(slow.body.writeLatency.avgMs > DEGRADED_AVG_WRITE_MS);

      const fast = await getDatabaseHealth({
        db,
        collections: ['devices'],
        writeSamples: 2,
        now: FIXED_NOW,
        measureWrite: async () => [40, 60]
      });
      assert.equal(fast.body.writeLatency.avgMs, 50);
      assert.equal(fast.body.status, 'ok');
    });

    it('reports ok with HTTP-like 200 on a healthy store', async (t) => {
      const db = await fresh(t);
      if (!db) return;
      await db.collection('devices').insertOne({ deviceId: 'd1' });
      const result = await getDatabaseHealth({
        db,
        collections: ['devices'],
        writeSamples: 3,
        now: FIXED_NOW,
        measureWrite: async () => [1, 2, 3]
      });
      assert.equal(result.status, 200);
      assert.equal(result.body.status, 'ok');
      assert.deepEqual(result.body.collectionErrors, []);
      assert.equal(result.body.version, DB_HEALTH_VERSION);
      assert.equal(result.body.checkedAt, FIXED_NOW.toISOString());
      assert.equal(result.body.writeLatency.samples, 3);
    });

    it('reports down with 503 when every collection read fails', async (t) => {
      const db = await fresh(t);
      if (!db) return;
      const result = await getDatabaseHealth({
        db: brokenDb('the connection was lost'),
        collections: ['telemetry_points', 'devices'],
        writeSamples: 0,
        now: FIXED_NOW
      });
      assert.equal(result.status, 503);
      assert.equal(result.body.status, 'down');
      assert.deepEqual(result.body.collections, [
        { name: 'telemetry_points', count: null },
        { name: 'devices', count: null }
      ]);
      assert.equal(result.body.collectionErrors.length, 2);
    });

    it('a single failing collection gives count null with an error entry and stays usable', async (t) => {
      const db = await fresh(t);
      if (!db) return;
      await db.collection('telemetry_points').insertMany([{ a: 1 }, { a: 2 }]);
      const result = await getDatabaseHealth({
        db: storeWithFailingCollection(db, 'rule_audit_logs'),
        collections: ['telemetry_points', 'rule_audit_logs'],
        writeSamples: 0,
        now: FIXED_NOW
      });
      assert.deepEqual(result.body.collections, [
        { name: 'telemetry_points', count: 2 },
        { name: 'rule_audit_logs', count: null }
      ]);
      assert.equal(result.body.collectionErrors.length, 1);
      assert.equal(result.body.collectionErrors[0].name, 'rule_audit_logs');
      assert.equal(result.body.status, 'degraded');
      assert.equal(result.status, 200);
    });

    it('the write probe leaves the probe collection empty', async (t) => {
      const db = await fresh(t);
      if (!db) return;
      const timings = await measureWriteLatency(db, { samples: 4 });
      assert.equal(timings.length, 4);
      for (const ms of timings) {
        assert.equal(typeof ms, 'number');
        assert.ok(Number.isFinite(ms) && ms >= 0);
      }
      assert.equal(await db.collection(HEALTH_PROBE_COLLECTION).countDocuments({}), 0);
    });

    it('the default probe runs DB_HEALTH_WRITE_SAMPLES times and cleans up', async (t) => {
      const db = await fresh(t);
      if (!db) return;
      await withEnv({ DB_HEALTH_WRITE_SAMPLES: '3' }, async () => {
        const result = await getDatabaseHealth({ db, collections: ['devices'], now: FIXED_NOW });
        assert.equal(result.body.writeLatency.samples, 3);
      });
      assert.equal(await db.collection(HEALTH_PROBE_COLLECTION).countDocuments({}), 0);
    });
  });
}

describe('getDatabaseHealth on connection states and redaction', () => {
  it('reports down with 503 when the database is disconnected', async () => {
    const conn = new DatabaseConnection({ uri: 'mongodb://127.0.0.1:1/nexusflow', maxRetries: 0 });
    const result = await getDatabaseHealth({ db: conn, collections: ['devices'], writeSamples: 0, now: FIXED_NOW });
    assert.equal(result.status, 503);
    assert.equal(result.body.status, 'down');
    assert.equal(result.body.mode, 'disconnected');
    assert.equal(result.body.connection.state, 'disconnected');
  });

  it('body never contains the connection string or its password', async () => {
    const conn = new DatabaseConnection({ uri: 'mongodb://kuldeep:pa55word@127.0.0.1:1/nexusflow', maxRetries: 0 });
    const result = await getDatabaseHealth({
      db: conn,
      collections: ['devices'],
      writeSamples: 1,
      now: FIXED_NOW,
      measureWrite: async () => {
        throw new Error('write failed against mongodb://kuldeep:pa55word@127.0.0.1:1/nexusflow');
      }
    });
    const text = JSON.stringify(result.body);
    assert.equal(text.includes('pa55word'), false);
    assert.equal(text.includes('kuldeep'), false);
    assert.equal(CONN_PATTERN.test(text), false);
    assert.equal(result.body.connection.host, '127.0.0.1:1');
    assert.equal(result.body.connection.database, 'nexusflow');
  });

  it('a thrown error with a connection string in its message is redacted in the body', async () => {
    const result = await getDatabaseHealth({
      db: brokenDb('auth failed for mongodb://user:secret123@host:27017/db'),
      collections: ['devices'],
      writeSamples: 0,
      now: FIXED_NOW
    });
    const text = JSON.stringify(result.body);
    assert.equal(text.includes('secret123'), false);
    assert.equal(CONN_PATTERN.test(text), false);
  });

  it('never throws: an invalid option returns 503 down with the redacted placeholder', async () => {
    const result = await getDatabaseHealth({ db: new InMemoryStore(), collections: 'devices' });
    assert.deepEqual(result, { status: 503, body: { status: 'down', error: '<redacted>' } });
  });
});
