'use strict';

/**
 * seedRules: adds the 5 preset industrial rules to the rule_definitions collection.
 *
 * Each rule is a three-step graph: an input (one sensor type), a condition (a
 * threshold) and an action (raise an alert). Rules start switched off.
 *
 * Safe to run again and again. A rule that already exists gets its name and graph
 * set back to this list, but its version and its on/off switch are kept, so a rule
 * you saved or switched on is not reset. --activate switches the presets on.
 *
 * Usage:
 *   npm run seed:rules -- --dry-run     show the plan, touch nothing
 *   npm run seed:rules                  write the 5 rules (switched off) to MONGODB_URI
 *   npm run seed:rules -- --activate    also switch the 5 rules on
 *
 * Other flags: --allow-remote (needs SEED_CONFIRM=yes), --target=<database name>, --json, --help
 */

const { COLLECTION_NAME, DEFAULT_VERSION, buildRuleDefinition } = require('../src/database/models/RuleDefinition');
const common = require('./seedCommon');

/** The five presets and their thresholds. */
const PRESET_RULES = Object.freeze([
  { ruleId: 'high-temp-alarm', name: 'High temperature alarm', sensorType: 'temperature', operator: '>', threshold: 80, unit: 'C', severity: 'critical' },
  { ruleId: 'vibration-critical', name: 'Critical vibration', sensorType: 'vibration', operator: '>', threshold: 10, unit: 'mm/s', severity: 'critical' },
  { ruleId: 'pressure-drop-warning', name: 'Pressure drop warning', sensorType: 'pressure', operator: '<', threshold: 4, unit: 'bar', severity: 'warning' },
  { ruleId: 'humidity-high', name: 'High humidity warning', sensorType: 'humidity', operator: '>', threshold: 70, unit: '%', severity: 'warning' },
  { ruleId: 'flow-stall', name: 'Flow stall warning', sensorType: 'flow', operator: '<', threshold: 5, unit: 'L/min', severity: 'warning' }
]);

const USAGE = 'Usage: npm run seed:rules -- [--dry-run] [--activate] [--allow-remote] [--target=<database name>] [--json]';

/** The validated rule documents (no database needed). */
function buildPresetRules({ activate = false } = {}) {
  return PRESET_RULES.map((spec) =>
    buildRuleDefinition({
      ruleId: spec.ruleId,
      name: spec.name,
      nodes: [
        { id: 'input', type: 'input', position: { x: 0, y: 0 }, data: { sensorType: spec.sensorType } },
        {
          id: 'condition',
          type: 'condition',
          position: { x: 260, y: 0 },
          data: { operator: spec.operator, threshold: spec.threshold, unit: spec.unit }
        },
        { id: 'action', type: 'action', position: { x: 520, y: 0 }, data: { action: 'raise_alert', severity: spec.severity } }
      ],
      edges: [
        { id: 'input-condition', source: 'input', target: 'condition' },
        { id: 'condition-action', source: 'condition', target: 'action' }
      ],
      version: DEFAULT_VERSION,
      isActive: Boolean(activate)
    })
  );
}

/** Fields an existing rule gets back on every run. version is kept; isActive changes only with --activate. */
function ruleFieldsFor(activate) {
  return (doc) => {
    const fields = { name: doc.name, nodes: doc.nodes, edges: doc.edges };
    if (activate) fields.isActive = true;
    return fields;
  };
}

/**
 * Seeds the preset rules. `db` is an open connection (or an in-memory store with the
 * same collection(name) method). Resolves { status, body }.
 */
async function seedRules({ db = null, rules = null, dryRun = false, activate = false, logger = common.SILENT_LOGGER } = {}) {
  let docs;
  try {
    docs = (rules || buildPresetRules({ activate })).map((r) => buildRuleDefinition(r));
  } catch (err) {
    return { status: common.EXIT_USAGE, body: { error: `The rule list is not valid: ${err.message}` } };
  }
  const ids = docs.map((d) => d.ruleId);
  if (new Set(ids).size !== ids.length) {
    return { status: common.EXIT_USAGE, body: { error: 'The rule list has the same ruleId twice.' } };
  }
  if (dryRun) {
    return {
      status: common.EXIT_OK,
      body: {
        collection: COLLECTION_NAME,
        planned: docs.length,
        written: 0,
        matched: 0,
        upserted: 0,
        skipped: 0,
        dryRun: true,
        activated: Boolean(activate)
      }
    };
  }
  if (!db) return { status: common.EXIT_FAILED, body: { error: common.DB_UNAVAILABLE_MESSAGE } };
  try {
    const counts = await common.writeByKey(db, COLLECTION_NAME, 'ruleId', docs, ruleFieldsFor(activate));
    return {
      status: common.EXIT_OK,
      body: { collection: COLLECTION_NAME, ...counts, dryRun: false, activated: Boolean(activate) }
    };
  } catch (err) {
    logger.error(`rules seed failed: ${err && err.name ? err.name : 'error'}`);
    return { status: common.EXIT_FAILED, body: { error: common.WRITE_FAILED_MESSAGE } };
  }
}

/** Hand-written argv parsing. */
function parseArgs(argv) {
  return common.parseFlags(argv, {
    booleans: ['dry-run', 'activate', 'allow-remote', 'json'],
    values: ['target']
  });
}

function describeRulesResult(body) {
  if (body.dryRun) {
    const onOff = body.activated ? 'switched on' : 'switched off';
    return `Dry run for rules: ${body.planned} rules would be checked (${onOff}). Nothing was written.\n`;
  }
  const changed = body.written - body.upserted;
  return `Rules seeded: ${body.planned} planned, ${body.upserted} added, ${changed} updated, ${body.skipped} already up to date. Running it again is safe.\n`;
}

async function main(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  return common.runCli({
    argv,
    parse: parseArgs,
    usage: USAGE,
    run: (opts) =>
      common.runWithOptions({
        opts,
        seedWith: (db) => seedRules({ db, dryRun: opts.dryRun, activate: opts.activate })
      }),
    describe: describeRulesResult,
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
  PRESET_RULES,
  USAGE,
  buildPresetRules,
  ruleFieldsFor,
  seedRules,
  parseArgs,
  describeRulesResult,
  main
};
