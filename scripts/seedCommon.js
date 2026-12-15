'use strict';

/**
 * Shared pieces of the two seed scripts (scripts/seedFleet.js, scripts/seedRules.js).
 *
 *  - parseFlags(argv, spec): hand-written command-line parsing. Unknown flags and
 *    stray words are usage errors (exit 2), never silently ignored.
 *  - resolveUri(env): the database address from MONGODB_URI, or the local default.
 *  - refusalFor(options): the safety gate. It runs before any connection is
 *    opened. It returns a fixed sentence when the write must be refused, or null
 *    when the write may go ahead. The sentence never contains the address.
 *  - openDatabase(uri): a connection with no in-memory fallback. A seed that cannot
 *    reach MongoDB reports a failure instead of pretending it worked.
 *  - writeByKey(db, collection, key, docs, fieldsFor): inserts new documents and
 *    updates existing ones, using only the fields the caller names for existing ones.
 *  - runWithOptions(...): the dry-run / refusal / connect / close sequence.
 *  - runCli(...): the shared command-line runner (help, --json, exit codes).
 *
 * Exit codes: 0 success or dry run, 1 the database could not be used or a write
 * failed, 2 bad flags or a refused target. Nothing here prints a connection
 * string, a password or a credential.
 */

const { DatabaseConnection, isProductionUri, DEFAULT_URI } = require('../src/database/dbConnection');

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

const DB_UNAVAILABLE_MESSAGE =
  'Could not reach the database. Start MongoDB or check the address, then run the script again. Nothing was written.';
const WRITE_FAILED_MESSAGE =
  'The seed stopped before it finished. Check the database and run the script again; running it again is safe.';
const UNEXPECTED_MESSAGE =
  'The seed stopped unexpectedly. Check the database and run the script again; running it again is safe.';

const SILENT_LOGGER = Object.freeze({ info() {}, warn() {}, error() {}, debug() {}, log() {} });

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

/** "dry-run" becomes "dryRun". */
function camelCase(name) {
  return name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

/** Echoes a flag name back only when it is a plain flag-shaped word, so odd input never reaches a message. */
function showName(name) {
  return /^[a-z-]{1,30}$/.test(name) ? `--${name}` : 'that option';
}

/**
 * Parses argv for one script. `booleans` and `values` list the flags that script
 * accepts; anything else is a UsageError. Values use the --name=value form.
 */
function parseFlags(argv, { booleans = [], values = [] } = {}) {
  const out = {
    help: false,
    dryRun: false,
    prune: false,
    allowRemote: false,
    activate: false,
    json: false,
    target: null
  };
  for (const arg of Array.isArray(argv) ? argv : []) {
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (typeof arg !== 'string' || !arg.startsWith('--')) {
      throw new UsageError('Unexpected words on the command line. Flags start with --.');
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (booleans.includes(name)) {
      if (value !== undefined) throw new UsageError(`${showName(name)} does not take a value.`);
      out[camelCase(name)] = true;
    } else if (values.includes(name)) {
      if (!value) throw new UsageError(`--${name} needs a value, for example --${name}=nexusflow.`);
      out[camelCase(name)] = value;
    } else {
      throw new UsageError(`Unknown option ${showName(name)}.`);
    }
  }
  return out;
}

/** The database address the scripts use: MONGODB_URI when set, otherwise the local default. */
function resolveUri(env = process.env) {
  const fromEnv = env && typeof env.MONGODB_URI === 'string' ? env.MONGODB_URI.trim() : '';
  return fromEnv || DEFAULT_URI;
}

/** Host names and database name from a MongoDB address, without credentials, ports or options. */
function describeUri(uri) {
  const m = /^mongodb(\+srv)?:\/\/(?:[^@/]*@)?([^/?]*)(?:\/([^?]*))?/i.exec(String(uri || ''));
  if (!m) return null;
  const hosts = m[2]
    .split(',')
    .filter(Boolean)
    .map((h) => (h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.replace(/:\d+$/, '')).toLowerCase());
  return { srv: Boolean(m[1]), hosts, database: m[3] || '' };
}

/** Only the two local names count as loopback for this script. */
function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1';
}

/**
 * Returns a fixed refusal sentence, or null when the write may go ahead.
 *  - a production or hosted address is refused unless allowRemote is set
 *  - allowRemote also needs env.SEED_CONFIRM === 'yes'
 *  - a host other than localhost or 127.0.0.1 needs an explicit target, and the
 *    target must name the database given in the address
 */
function refusalFor({ uri, allowRemote = false, target = null, env = process.env }) {
  const info = describeUri(uri);
  if (!info) {
    return 'Refused: the database address is not a MongoDB address (it must start with mongodb:// or mongodb+srv://).';
  }
  if (isProductionUri(uri) && !allowRemote) {
    return 'Refused: this address looks like a hosted or production database. Use a local database, or pass --allow-remote only after you have checked the target.';
  }
  if (allowRemote && (env || {}).SEED_CONFIRM !== 'yes') {
    return 'Refused: --allow-remote also needs SEED_CONFIRM=yes set in the environment.';
  }
  const local = info.hosts.length > 0 && info.hosts.every(isLoopbackHost);
  if (!local && target === null) {
    return 'Refused: this is not a local database. Pass --target=<database name> to confirm which database to write to.';
  }
  if (target !== null && target !== info.database) {
    return 'Refused: --target does not match the database name in the address.';
  }
  return null;
}

/**
 * Connects without the in-memory fallback. Resolves the connection, or null when
 * MongoDB cannot be reached (the caller reports DB_UNAVAILABLE_MESSAGE).
 */
async function openDatabase(uri, logger = SILENT_LOGGER) {
  const conn = new DatabaseConnection({
    uri,
    allowMemoryFallback: false,
    maxRetries: 1,
    serverSelectionTimeoutMS: 3000,
    logger
  });
  try {
    await conn.connect();
  } catch (err) {
    await conn.close().catch(() => {});
    return null;
  }
  if (conn.mode !== 'mongodb') {
    await conn.close().catch(() => {});
    return null;
  }
  return conn;
}

/** Creates the unique index the upserts are keyed on. Creating an existing identical index is a no-op. */
async function ensureUniqueIndex(collection, field, name) {
  await collection.createIndex({ [field]: 1 }, { unique: true, name });
}

/**
 * Writes documents keyed on `key`.
 *  - a key not yet in the collection is inserted in full
 *  - a key already present is updated with only the fields fieldsFor(doc) returns,
 *    so values the app changes later (a reading timestamp, a saved version) are kept
 * Counts: written = inserted + changed; skipped = planned - written (already matched).
 */
async function writeByKey(db, collectionName, key, docs, fieldsFor) {
  if (!docs.length) return { planned: 0, written: 0, matched: 0, upserted: 0, skipped: 0 };
  const col = db.collection(collectionName);
  await ensureUniqueIndex(col, key, `${key}_1`);
  const rows = await col.find({}, { projection: { [key]: 1, _id: 0 } }).toArray();
  const existing = new Set(rows.map((r) => r[key]));
  let inserted = 0;
  const ops = docs.map((doc) => {
    if (existing.has(doc[key])) {
      return { updateOne: { filter: { [key]: doc[key] }, update: { $set: fieldsFor(doc) } } };
    }
    inserted++;
    return { insertOne: { document: { ...doc } } };
  });
  const result = await col.bulkWrite(ops, { ordered: false });
  const changed = Number(result && result.modifiedCount) || 0;
  const written = inserted + changed;
  return {
    planned: docs.length,
    written,
    matched: docs.length - inserted,
    upserted: inserted,
    skipped: docs.length - written
  };
}

/**
 * The dry-run / safety-gate / connect / close sequence shared by both scripts.
 * `seedWith(db)` receives the open connection, or null for a dry run.
 */
async function runWithOptions({ opts, env = process.env, seedWith }) {
  if (opts.dryRun) return seedWith(null);
  const uri = resolveUri(env);
  const refusal = refusalFor({ uri, allowRemote: opts.allowRemote, target: opts.target, env });
  if (refusal) return { status: EXIT_USAGE, body: { error: refusal } };
  const conn = await openDatabase(uri);
  if (!conn) return { status: EXIT_FAILED, body: { error: DB_UNAVAILABLE_MESSAGE } };
  try {
    return await seedWith(conn);
  } finally {
    await conn.close().catch(() => {});
  }
}

/**
 * Runs one script from its argv. `parse` turns argv into options (throws
 * UsageError). `run(opts)` resolves { status, body }. `describe(body)` returns the
 * plain lines printed on success. Usage errors are one line on stderr.
 */
async function runCli({ argv, parse, usage, run, describe, stdout, stderr }) {
  let opts;
  try {
    opts = parse(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    stderr.write(`${err.message} ${usage}\n`);
    return EXIT_USAGE;
  }
  if (opts.help) {
    stdout.write(`${usage}\n`);
    return EXIT_OK;
  }
  let result;
  try {
    result = await run(opts);
  } catch (err) {
    stderr.write(`${UNEXPECTED_MESSAGE}\n`);
    return EXIT_FAILED;
  }
  const { status, body } = result;
  if (opts.json) stdout.write(`${JSON.stringify(body)}\n`);
  else if (status === EXIT_OK) stdout.write(describe(body));
  else stderr.write(`${body.error}\n`);
  return status;
}

module.exports = {
  EXIT_OK,
  EXIT_FAILED,
  EXIT_USAGE,
  DB_UNAVAILABLE_MESSAGE,
  WRITE_FAILED_MESSAGE,
  UNEXPECTED_MESSAGE,
  SILENT_LOGGER,
  UsageError,
  parseFlags,
  resolveUri,
  describeUri,
  isLoopbackHost,
  refusalFor,
  openDatabase,
  ensureUniqueIndex,
  writeByKey,
  runWithOptions,
  runCli
};
