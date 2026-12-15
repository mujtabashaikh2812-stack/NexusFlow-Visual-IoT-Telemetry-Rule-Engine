'use strict';

/**
 * Tests for scripts/seedFleet.js, scripts/seedRules.js and scripts/seedCommon.js.
 *
 * Most tests use the in-memory store, so they run with no database. One test runs
 * against a real mongod through tests/helpers.realMongo.js and skips visibly when
 * mongod cannot start here.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { InMemoryStore } = require('../src/database/inMemoryMock');
const { DEVICE_STATUSES, DEVICE_ID_PATTERN } = require('../src/database/models/Device');

// Same rule the Device model applies to firmwareVersion (not exported by the model).
const FIRMWARE_PATTERN = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/;
const { startRealMongo } = require('./helpers.realMongo');
const common = require('../scripts/seedCommon');
const fleet = require('../scripts/seedFleet');
const rules = require('../scripts/seedRules');

const ROOT = path.join(__dirname, '..');
const SCRIPTS_DIR = path.join(ROOT, 'scripts');

function capture() {
  const out = { stdout: '', stderr: '' };
  return {
    out,
    io: {
      stdout: { write: (s) => { out.stdout += s; } },
      stderr: { write: (s) => { out.stderr += s; } }
    }
  };
}

// --------------------------------------------------------------- fleet contents

test('fleet: 20 devices with the member mix of prefixes', () => {
  const devices = fleet.buildFleet();
  assert.equal(devices.length, 20);
  const byPrefix = {};
  for (const d of devices) {
    const prefix = d.deviceId.split('-')[0];
    byPrefix[prefix] = (byPrefix[prefix] || 0) + 1;
  }
  assert.deepEqual(byPrefix, { TURBINE: 5, BOILER: 4, VIBRATION: 4, ENV: 4, PUMP: 3 });
});

test('fleet: device ids are unique, valid, and match the seeded pattern', () => {
  const ids = fleet.buildFleet().map((d) => d.deviceId);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) {
    assert.match(id, DEVICE_ID_PATTERN);
    assert.match(id, fleet.SEEDED_ID_PATTERN);
  }
  assert.ok(ids.includes('VIBRATION-01'));
});

test('fleet: every allowed status is used, and the counts are 14 online, 3 offline, 2 maintenance, 1 retired', () => {
  const counts = {};
  for (const d of fleet.buildFleet()) counts[d.status] = (counts[d.status] || 0) + 1;
  for (const status of DEVICE_STATUSES) assert.ok(counts[status] > 0, `status ${status} is used`);
  assert.deepEqual(counts, { online: 14, offline: 3, maintenance: 2, retired: 1 });
});

test('fleet: firmware looks like 2.4.1, sensor types are unique per device, lastSeenAt starts empty', () => {
  for (const d of fleet.buildFleet()) {
    assert.match(d.firmwareVersion, FIRMWARE_PATTERN);
    const types = d.sensors.map((s) => s.sensorType);
    assert.equal(new Set(types).size, types.length);
    assert.equal(d.lastSeenAt, null);
  }
});

test('fleet: catalogFields leaves out lastSeenAt and deviceId', () => {
  const doc = fleet.buildFleet()[0];
  const fields = fleet.catalogFields({ ...doc, lastSeenAt: new Date() });
  assert.equal('lastSeenAt' in fields, false);
  assert.equal('deviceId' in fields, false);
  assert.equal(fields.name, doc.name);
});

// --------------------------------------------------------------- preset rules

test('rules: five presets with the member thresholds, all switched off by default', () => {
  const docs = rules.buildPresetRules();
  assert.equal(docs.length, 5);
  assert.equal(new Set(docs.map((d) => d.ruleId)).size, 5);
  const summary = docs.map((d) => {
    const cond = d.nodes.find((n) => n.id === 'condition').data;
    return `${d.ruleId}:${d.nodes.find((n) => n.id === 'input').data.sensorType}${cond.operator}${cond.threshold}${cond.unit}`;
  });
  assert.deepEqual(summary, [
    'high-temp-alarm:temperature>80C',
    'vibration-critical:vibration>10mm/s',
    'pressure-drop-warning:pressure<4bar',
    'humidity-high:humidity>70%',
    'flow-stall:flow<5L/min'
  ]);
  for (const d of docs) {
    assert.equal(d.isActive, false);
    assert.equal(d.version, 1);
    assert.equal(d.nodes.length, 3);
    assert.equal(d.edges.length, 2);
  }
  assert.ok(rules.buildPresetRules({ activate: true }).every((d) => d.isActive === true));
});

test('rules: existing rules keep their version and switch state unless --activate is given', () => {
  const plain = rules.ruleFieldsFor(false)(rules.buildPresetRules()[0]);
  assert.equal('isActive' in plain, false);
  assert.equal('version' in plain, false);
  const on = rules.ruleFieldsFor(true)(rules.buildPresetRules()[0]);
  assert.equal(on.isActive, true);
});

// --------------------------------------------------------------- argument parsing

test('parseArgs: known flags parse; unknown words and flags are usage errors', () => {
  assert.equal(fleet.parseArgs(['--dry-run']).dryRun, true);
  assert.equal(fleet.parseArgs(['--prune']).prune, true);
  assert.equal(fleet.parseArgs(['--target=nexusflow']).target, 'nexusflow');
  assert.equal(rules.parseArgs(['--activate']).activate, true);
  assert.equal(fleet.parseArgs(['--help']).help, true);
  assert.throws(() => fleet.parseArgs(['--bogus']), common.UsageError);
  assert.throws(() => fleet.parseArgs(['stray']), common.UsageError);
  assert.throws(() => fleet.parseArgs(['--dry-run=yes']), common.UsageError);
  assert.throws(() => fleet.parseArgs(['--target']), common.UsageError);
  assert.throws(() => rules.parseArgs(['--prune']), common.UsageError);
});

test('parseArgs: --prune cannot be combined with --dry-run', () => {
  assert.throws(() => fleet.parseArgs(['--prune', '--dry-run']), common.UsageError);
});

// --------------------------------------------------------------- safety gate

test('refusalFor: local addresses pass; other hosts, hosted addresses and bad targets are refused', () => {
  assert.equal(common.refusalFor({ uri: 'mongodb://127.0.0.1:27017/nexusflow' }), null);
  assert.equal(common.refusalFor({ uri: 'mongodb://localhost:27017/nexusflow' }), null);
  assert.notEqual(common.refusalFor({ uri: 'mongodb://[::1]:27017/nexusflow' }), null);
  assert.notEqual(common.refusalFor({ uri: 'mongodb://db.example.org:27017/nexusflow' }), null);
  assert.equal(common.refusalFor({ uri: 'mongodb://db.example.org:27017/nexusflow', target: 'nexusflow' }), null);
  assert.notEqual(common.refusalFor({ uri: 'mongodb://db.example.org:27017/nexusflow', target: 'other' }), null);
  assert.notEqual(common.refusalFor({ uri: 'mongodb+srv://cluster0.mongodb.net/nexusflow' }), null);
  assert.notEqual(common.refusalFor({ uri: 'postgres://localhost/nexusflow' }), null);
});

test('refusalFor: remote writes also need --allow-remote and SEED_CONFIRM=yes', () => {
  const uri = 'mongodb+srv://cluster0.mongodb.net/nexusflow';
  assert.notEqual(common.refusalFor({ uri, allowRemote: true, target: 'nexusflow', env: {} }), null);
  assert.equal(common.refusalFor({ uri, allowRemote: true, target: 'nexusflow', env: { SEED_CONFIRM: 'yes' } }), null);
});

test('refusalFor: a refusal never shows credentials from the address', () => {
  const uri = 'mongodb://example-user:not-a-real-secret@db.example.org:27017/nexusflow';
  const message = common.refusalFor({ uri });
  assert.notEqual(message, null);
  assert.equal(message.includes('not-a-real-secret'), false);
  assert.equal(message.includes('example-user'), false);
  assert.equal(message.includes('db.example.org'), false);
});

test('refusal before any write: a non-local address with no target gives exit 2 and never connects', async () => {
  const { out, io } = capture();
  const code = await rules.main(['--target=wrong'], io);
  assert.equal(code, 2);
  assert.equal(out.stdout, '');
  const saved = process.env.MONGODB_URI;
  process.env.MONGODB_URI = 'mongodb://db.example.org:27017/nexusflow';
  try {
    const seeded = await common.runWithOptions({
      opts: { dryRun: false, allowRemote: false, target: null },
      seedWith: () => ({ status: 0, body: {} })
    });
    assert.equal(seeded.status, 2);
    assert.match(seeded.body.error, /--target/);
  } finally {
    if (saved === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = saved;
  }
});

// --------------------------------------------------------------- seeding into a store

test('seedFleet dry run: plans 20 devices, writes nothing, needs no database', async () => {
  const { status, body } = await fleet.seedFleet({ dryRun: true });
  assert.equal(status, 0);
  assert.deepEqual(body, {
    collection: 'devices',
    planned: 20,
    written: 0,
    matched: 0,
    upserted: 0,
    skipped: 0,
    dryRun: true,
    pruned: 0
  });
});

test('seedFleet: first run adds 20; second run writes nothing and reports 20 already up to date', async () => {
  const db = new InMemoryStore();
  const first = await fleet.seedFleet({ db });
  assert.equal(first.status, 0);
  assert.deepEqual(
    { planned: first.body.planned, written: first.body.written, upserted: first.body.upserted, skipped: first.body.skipped },
    { planned: 20, written: 20, upserted: 20, skipped: 0 }
  );
  assert.equal(await db.collection('devices').countDocuments({}), 20);

  const second = await fleet.seedFleet({ db });
  assert.equal(second.status, 0);
  assert.deepEqual(
    { written: second.body.written, matched: second.body.matched, upserted: second.body.upserted, skipped: second.body.skipped },
    { written: 0, matched: 20, upserted: 0, skipped: 20 }
  );
  assert.equal(await db.collection('devices').countDocuments({}), 20);
});

test('seedFleet: a changed device is put back to the list, and its lastSeenAt is kept', async () => {
  const db = new InMemoryStore();
  await fleet.seedFleet({ db });
  const seenAt = new Date('2026-12-14T08:30:00Z');
  const col = db.collection('devices');
  await col.updateOne({ deviceId: 'TURBINE-01' }, { $set: { lastSeenAt: seenAt, status: 'retired' } });

  const again = await fleet.seedFleet({ db });
  assert.equal(again.body.written, 1);
  assert.equal(again.body.skipped, 19);
  const row = await col.findOne({ deviceId: 'TURBINE-01' });
  assert.equal(row.status, 'online');
  assert.equal(new Date(row.lastSeenAt).getTime(), seenAt.getTime());
});

test('seedRules: first run adds 5 switched-off rules; second run writes nothing', async () => {
  const db = new InMemoryStore();
  const first = await rules.seedRules({ db });
  assert.equal(first.status, 0);
  assert.equal(first.body.upserted, 5);
  assert.equal(first.body.activated, false);
  const second = await rules.seedRules({ db });
  assert.equal(second.body.written, 0);
  assert.equal(second.body.skipped, 5);
  assert.equal(await db.collection('rule_definitions').countDocuments({ isActive: false }), 5);
});

test('seedRules: a rule switched on by hand stays on after a plain re-seed, and --activate switches presets on', async () => {
  const db = new InMemoryStore();
  await rules.seedRules({ db });
  await db.collection('rule_definitions').updateOne({ ruleId: 'flow-stall' }, { $set: { isActive: true, version: 3 } });
  await rules.seedRules({ db });
  const kept = await db.collection('rule_definitions').findOne({ ruleId: 'flow-stall' });
  assert.equal(kept.isActive, true);
  assert.equal(kept.version, 3);
  const activated = await rules.seedRules({ db, activate: true });
  assert.equal(activated.body.activated, true);
  assert.equal(await db.collection('rule_definitions').countDocuments({ isActive: true }), 5);
});

test('seedFleet: prune removes only seeded-looking devices that are not in the list', async () => {
  const db = new InMemoryStore();
  await fleet.seedFleet({ db });
  const col = db.collection('devices');
  await col.insertOne({ deviceId: 'ENV-99', name: 'Old station', sensors: [], status: 'retired', lastSeenAt: null });
  await col.insertOne({ deviceId: 'OTHER-1', name: 'Not ours', sensors: [], status: 'online', lastSeenAt: null });

  const kept = await fleet.seedFleet({ db, prune: false });
  assert.equal(kept.body.pruned, 0);
  assert.ok(await col.findOne({ deviceId: 'ENV-99' }));

  const pruned = await fleet.seedFleet({ db, prune: true });
  assert.equal(pruned.body.pruned, 1);
  assert.equal(await col.findOne({ deviceId: 'ENV-99' }), null);
  assert.ok(await col.findOne({ deviceId: 'OTHER-1' }));
  assert.equal(await col.countDocuments({}), 21);
});

test('seedFleet: no database and not a dry run gives a status 1 message with no address', async () => {
  const result = await fleet.seedFleet({ db: null });
  assert.equal(result.status, 1);
  assert.equal(result.body.error, common.DB_UNAVAILABLE_MESSAGE);
  assert.equal(/mongodb:\/\//.test(result.body.error), false);
});

test('seedFleet: a failing write reports the fixed message, not the raw error text', async () => {
  const broken = {
    collection: () => ({
      createIndex: async () => {},
      find: () => ({ toArray: async () => { throw new Error('secret detail mongodb://user:pw@host'); } }),
      bulkWrite: async () => {}
    })
  };
  const result = await fleet.seedFleet({ db: broken });
  assert.equal(result.status, 1);
  assert.equal(result.body.error, common.WRITE_FAILED_MESSAGE);
  assert.equal(result.body.error.includes('pw@'), false);
});

// --------------------------------------------------------------- command output and exit codes

test('main: dry run prints the plan and exits 0; --json prints the same counts as JSON', async () => {
  const plain = capture();
  assert.equal(await fleet.main(['--dry-run'], plain.io), 0);
  assert.match(plain.out.stdout, /Dry run for devices: 20 devices would be checked\. Nothing was written\./);

  const json = capture();
  assert.equal(await rules.main(['--dry-run', '--json'], json.io), 0);
  const body = JSON.parse(json.out.stdout);
  assert.equal(body.collection, 'rule_definitions');
  assert.equal(body.planned, 5);
  assert.equal(body.dryRun, true);
});

test('main: an unknown flag prints one line on stderr and exits 2', async () => {
  const { out, io } = capture();
  assert.equal(await fleet.main(['--bogus'], io), 2);
  assert.match(out.stderr, /Unknown option --bogus/);
  assert.equal(out.stdout, '');
});

// --------------------------------------------------------------- real MongoDB

test('real MongoDB: both seeds write once, and a second run writes nothing', async (t) => {
  const started = await startRealMongo();
  if (started.skip) return t.skip(started.skip);
  const { server } = started;
  let conn = null;
  try {
    conn = await common.openDatabase(server.getUri('nexusflow_seed_test'));
    assert.ok(conn, 'the real database accepts a connection');

    const f1 = await fleet.seedFleet({ db: conn });
    assert.equal(f1.body.written, 20);
    const f2 = await fleet.seedFleet({ db: conn });
    assert.equal(f2.body.written, 0);
    assert.equal(f2.body.skipped, 20);
    assert.equal(await conn.collection('devices').countDocuments({}), 20);

    const r1 = await rules.seedRules({ db: conn });
    assert.equal(r1.body.written, 5);
    const r2 = await rules.seedRules({ db: conn });
    assert.equal(r2.body.written, 0);
    assert.equal(await conn.collection('rule_definitions').countDocuments({}), 5);

    const indexes = await conn.collection('devices').indexes();
    assert.ok(indexes.some((ix) => ix.name === 'deviceId_1' && ix.unique === true));
  } finally {
    if (conn) await conn.close().catch(() => {});
    await server.stop();
  }
});

// --------------------------------------------------------------- static checks

function scriptFiles() {
  return fs.readdirSync(SCRIPTS_DIR).filter((f) => f.endsWith('.js')).map((f) => path.join(SCRIPTS_DIR, f));
}

test('scripts never delete everything or drop a database', () => {
  for (const file of scriptFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/deleteMany\(\s*\{\s*\}\s*\)/.test(text), false, `${path.basename(file)} has an unfiltered deleteMany`);
    assert.equal(/dropDatabase/.test(text), false, `${path.basename(file)} drops a database`);
    assert.equal(/\.drop\(\s*\)/.test(text), false, `${path.basename(file)} drops a collection`);
  }
});

test('scripts only require local files and the app database layer (no new packages)', () => {
  const allowedPrefixes = ['./', '../src/database/'];
  for (const file of scriptFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    const specs = [...text.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.ok(
        allowedPrefixes.some((p) => spec.startsWith(p)),
        `${path.basename(file)} requires ${spec}, which is not allowed`
      );
    }
  }
});

test('package.json: the two seed scripts exist, and no forbidden package was added', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['seed:fleet'], 'node scripts/seedFleet.js');
  assert.equal(pkg.scripts['seed:rules'], 'node scripts/seedRules.js');
  const all = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  for (const name of ['express', 'commander', 'yargs', 'minimist', 'faker', 'chance']) {
    assert.equal(name in all, false, `${name} must not be a dependency`);
  }
  assert.equal(pkg.dependencies.mongoose, '^8.9.5');
  assert.equal(pkg.devDependencies['mongodb-memory-server'], '^11.3.0');
});
