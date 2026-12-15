'use strict';

/**
 * seedFleet: adds the 20 demo devices to the devices collection.
 *
 * Safe to run again and again. A device that already exists gets its catalog
 * fields (name, sensors, firmware, status) set back to the list below. Its
 * lastSeenAt, the time of its last reading, is never written by this script.
 * No telemetry readings are written. Pruning is opt-in and removes only devices
 * whose ids look like the seeded ones (TURBINE-01 and so on) and that are not in
 * the list below.
 *
 * Usage:
 *   npm run seed:fleet -- --dry-run     show the plan, touch nothing
 *   npm run seed:fleet                  write the 20 devices to the database in MONGODB_URI
 *   npm run seed:fleet -- --prune       also remove seeded devices no longer in the list
 *
 * Other flags: --allow-remote (needs SEED_CONFIRM=yes), --target=<database name>, --json, --help
 */

const { COLLECTION_NAME, buildDevice } = require('../src/database/models/Device');
const common = require('./seedCommon');

const SEEDED_ID_PATTERN = /^(TURBINE|BOILER|VIBRATION|ENV|PUMP)-\d{2}$/;

/** The fleet, in order. Statuses cover every allowed value (online, offline, maintenance, retired). */
const FLEET_PLAN = Object.freeze([
  {
    prefix: 'TURBINE',
    label: 'Turbine',
    count: 5,
    statuses: ['online', 'online', 'online', 'maintenance', 'online'],
    sensors: [
      { sensorType: 'vibration', unit: 'mm/s' },
      { sensorType: 'temperature', unit: 'C' },
      { sensorType: 'rpm', unit: 'rpm' }
    ]
  },
  {
    prefix: 'BOILER',
    label: 'Boiler',
    count: 4,
    statuses: ['online', 'online', 'offline', 'online'],
    sensors: [
      { sensorType: 'temperature', unit: 'C' },
      { sensorType: 'pressure', unit: 'bar' }
    ]
  },
  {
    prefix: 'VIBRATION',
    label: 'Vibration monitor',
    count: 4,
    statuses: ['online', 'online', 'online', 'offline'],
    sensors: [
      { sensorType: 'vibration', unit: 'mm/s' },
      { sensorType: 'temperature', unit: 'C' }
    ]
  },
  {
    prefix: 'ENV',
    label: 'Environment station',
    count: 4,
    statuses: ['online', 'maintenance', 'online', 'online'],
    sensors: [
      { sensorType: 'temperature', unit: 'C' },
      { sensorType: 'humidity', unit: '%' }
    ]
  },
  {
    prefix: 'PUMP',
    label: 'Pump',
    count: 3,
    statuses: ['online', 'offline', 'retired'],
    sensors: [
      { sensorType: 'pressure', unit: 'bar' },
      { sensorType: 'flow', unit: 'L/min' }
    ]
  }
]);

const USAGE =
  'Usage: npm run seed:fleet -- [--dry-run] [--prune] [--allow-remote] [--target=<database name>] [--json]';

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** The 20 validated device documents (no database needed). */
function buildFleet() {
  const devices = [];
  let index = 0;
  for (const group of FLEET_PLAN) {
    for (let n = 1; n <= group.count; n++) {
      devices.push(
        buildDevice({
          deviceId: `${group.prefix}-${pad2(n)}`,
          name: `${group.label} ${n}`,
          sensors: group.sensors.map((s) => ({ ...s })),
          firmwareVersion: `${1 + (index % 3)}.${(index * 2) % 7}.0`,
          status: group.statuses[n - 1]
        })
      );
      index++;
    }
  }
  return devices;
}

/** Fields an existing device gets back on every run. lastSeenAt is deliberately left out. */
function catalogFields(doc) {
  const { deviceId, lastSeenAt, ...fields } = doc;
  return fields;
}

/** Removes seeded-looking devices that are not in the current list. Opt-in only. */
async function pruneStale(db, docs) {
  const keep = new Set(docs.map((d) => d.deviceId));
  const col = db.collection(COLLECTION_NAME);
  const rows = await col.find({}, { projection: { deviceId: 1, _id: 0 } }).toArray();
  const stale = rows
    .map((r) => r.deviceId)
    .filter((id) => typeof id === 'string' && SEEDED_ID_PATTERN.test(id) && !keep.has(id));
  if (stale.length === 0) return 0;
  const result = await col.bulkWrite(
    stale.map((id) => ({ deleteOne: { filter: { deviceId: id } } })),
    { ordered: false }
  );
  return Number(result && result.deletedCount) || 0;
}

/**
 * Seeds the devices. `db` is an open connection (or an in-memory store with the
 * same collection(name) method). Resolves { status, body }.
 */
async function seedFleet({ db = null, devices = null, dryRun = false, prune = false, logger = common.SILENT_LOGGER } = {}) {
  let docs;
  try {
    docs = (devices || buildFleet()).map((d) => buildDevice(d));
  } catch (err) {
    return { status: common.EXIT_USAGE, body: { error: `The device list is not valid: ${err.message}` } };
  }
  const ids = docs.map((d) => d.deviceId);
  if (new Set(ids).size !== ids.length) {
    return { status: common.EXIT_USAGE, body: { error: 'The device list has the same deviceId twice.' } };
  }
  if (dryRun) {
    return {
      status: common.EXIT_OK,
      body: { collection: COLLECTION_NAME, planned: docs.length, written: 0, matched: 0, upserted: 0, skipped: 0, dryRun: true, pruned: 0 }
    };
  }
  if (!db) return { status: common.EXIT_FAILED, body: { error: common.DB_UNAVAILABLE_MESSAGE } };
  try {
    const counts = await common.writeByKey(db, COLLECTION_NAME, 'deviceId', docs, catalogFields);
    const pruned = prune ? await pruneStale(db, docs) : 0;
    return { status: common.EXIT_OK, body: { collection: COLLECTION_NAME, ...counts, dryRun: false, pruned } };
  } catch (err) {
    logger.error(`devices seed failed: ${err && err.name ? err.name : 'error'}`);
    return { status: common.EXIT_FAILED, body: { error: common.WRITE_FAILED_MESSAGE } };
  }
}

/** Hand-written argv parsing. --prune needs a real run, so it cannot be combined with --dry-run. */
function parseArgs(argv) {
  const opts = common.parseFlags(argv, {
    booleans: ['dry-run', 'prune', 'allow-remote', 'json'],
    values: ['target']
  });
  if (opts.prune && opts.dryRun) {
    throw new common.UsageError('--prune cannot be combined with --dry-run. Run it without --dry-run to remove stale devices.');
  }
  return opts;
}

function describeFleetResult(body) {
  if (body.dryRun) {
    return `Dry run for devices: ${body.planned} devices would be checked. Nothing was written.\n`;
  }
  const changed = body.written - body.upserted;
  const removed = body.pruned ? `, ${body.pruned} stale removed` : '';
  return `Devices seeded: ${body.planned} planned, ${body.upserted} added, ${changed} updated, ${body.skipped} already up to date${removed}. Running it again is safe.\n`;
}

async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  return common.runCli({
    argv,
    parse: parseArgs,
    usage: USAGE,
    run: (opts) =>
      common.runWithOptions({
        opts,
        seedWith: (db) => seedFleet({ db, dryRun: opts.dryRun, prune: opts.prune })
      }),
    describe: describeFleetResult,
    stdout: io.stdout,
    stderr: io.stderr
  });
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  });
}

module.exports = {
  FLEET_PLAN,
  SEEDED_ID_PATTERN,
  USAGE,
  buildFleet,
  catalogFields,
  seedFleet,
  parseArgs,
  describeFleetResult,
  main
};
