'use strict';

/**
 * Day 22 branch certification facts.
 *
 * Lives in tools/, not scripts/: the test in tests/seedScripts.test.js bans Node
 * built-ins (fs, path, child_process) in every file under scripts/, and this
 * script needs them to read the repository and git history.
 *
 * Gathers the numbers for docs/DAY22_CERTIFICATION.md from the repository itself,
 * so nothing in the document is typed from memory. Read-only: it reads git
 * history, package.json, the model and index files, src/database and
 * .env.example. It makes no network or database calls and never reads .env,
 * so no connection string or secret can be printed.
 *
 *   node tools/branchCertification.js [--test-log=<file>]
 *   npm run certify -- --test-log=<file>
 *
 * --test-log takes a saved copy of "npm test" output. Its "# tests", "# pass",
 * "# fail" and "# skipped" lines give the test totals. Without it the table says
 * the totals were not supplied.
 *
 *  - collectCertificationFacts(rootDir, options)  returns the facts object.
 *  - renderCertificationMarkdown(facts)           returns the markdown summary.
 *  - parseTestSummary(text)                       reads the totals from saved output.
 *  - main()                                       prints the markdown; exit 1 on failure.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const AUTHOR_EMAIL = 'kuldeepbehera431@gmail.com';
const TEST_LOG_FLAG = '--test-log=';
// Names that may hold a secret: their default values are never printed.
const SECRET_NAME = /URI|PASS|SECRET|TOKEN|KEY|CRED/i;

function git(rootDir, args) {
  return execFileSync('git', ['-C', rootDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

/** Every file under dir, recursively, as absolute paths in sorted order. Empty when dir is missing. */
function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(full));
    else if (entry.isFile()) found.push(full);
  }
  return found.sort();
}

function relPath(rootDir, file) {
  return path.relative(rootDir, file).split(path.sep).join('/');
}

function modelFiles(rootDir) {
  return listFiles(path.join(rootDir, 'src', 'database', 'models')).filter((f) => f.endsWith('.js'));
}

/** { file, collection } for every model file, read from each module's COLLECTION_NAME export. */
function collectionsFromModels(rootDir) {
  return modelFiles(rootDir).map((file) => {
    const mod = require(file);
    if (typeof mod.COLLECTION_NAME !== 'string' || mod.COLLECTION_NAME === '') {
      throw new Error(`${relPath(rootDir, file)} does not export COLLECTION_NAME`);
    }
    return { file: relPath(rootDir, file), collection: mod.COLLECTION_NAME };
  });
}

/** Turns "{ deviceId: 1, timestamp: -1 }" text into { deviceId: 1, timestamp: -1 }. */
function parseKey(text) {
  const key = {};
  for (const m of text.matchAll(/['"]?([\w.]+)['"]?\s*:\s*(-?\d+)/g)) key[m[1]] = Number(m[2]);
  return key;
}

/**
 * Index declarations in the model files, read from the source text (the schema
 * objects are not exported). Fails if a .index( call cannot be read, so nothing
 * is skipped silently.
 */
function indexesDeclaredInModels(rootDir, collectionByFile) {
  const found = [];
  for (const file of modelFiles(rootDir)) {
    const source = fs.readFileSync(file, 'utf8');
    const rel = relPath(rootDir, file);
    const calls = source.matchAll(/\.index\(\s*(\{[^}]*\})\s*,\s*(\{[^}]*\})\s*\)/g);
    let readCount = 0;
    for (const [, keyText, optionText] of calls) {
      const nameMatch = optionText.match(/name:\s*'([^']+)'/);
      if (!nameMatch) throw new Error(`index in ${rel} has no name`);
      readCount += 1;
      found.push({ collection: collectionByFile.get(rel), name: nameMatch[1], key: parseKey(keyText), declaredIn: rel });
    }
    const totalCalls = (source.match(/\.index\(/g) || []).length;
    if (totalCalls !== readCount) throw new Error(`could not read every .index( call in ${rel}`);
  }
  return found;
}

/** Parses the variable names in .env.example. Commented lines carry their default value; others carry the name only. */
function parseEnvExample(text) {
  const vars = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(#\s*)?([A-Z][A-Z0-9_]*)\s*=(.*)$/);
    if (!m) continue;
    const commented = Boolean(m[1]);
    const name = m[2];
    let defaultValue = null;
    if (commented) {
      const raw = m[3].split(/\s+#/)[0].trim();
      defaultValue = SECRET_NAME.test(name) ? '(not shown)' : raw;
    }
    vars.push({ name, commented, defaultValue });
  }
  return vars;
}

/** Test totals from saved "npm test" (node --test) output. Null when no text is given. */
function parseTestSummary(text) {
  if (typeof text !== 'string') return null;
  const pick = (label) => {
    const m = text.match(new RegExp(`^# ${label} (\\d+)\\s*$`, 'm'));
    if (!m) throw new Error(`test output has no "# ${label}" line`);
    return Number(m[1]);
  };
  return { tests: pick('tests'), pass: pick('pass'), fail: pick('fail'), skipped: pick('skipped') };
}

/**
 * Collects every certification fact from the repository at rootDir.
 * options.testSummary: the object from parseTestSummary(), or null.
 */
function collectCertificationFacts(rootDir = ROOT_DIR, options = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

  const mine = git(rootDir, ['log', `--author=${AUTHOR_EMAIL}`, '--format=%ad', '--date=short'])
    .split('\n')
    .filter(Boolean);

  const modelCollections = collectionsFromModels(rootDir);
  const collectionByFile = new Map(modelCollections.map((m) => [m.file, m.collection]));
  const telemetryCollection = modelCollections.find((m) => m.file.endsWith('/TelemetryPoint.js')).collection;

  const { TIME_SERIES_INDEXES } = require(path.join(rootDir, 'src', 'database', 'indexes', 'timeSeriesIndexes.js'));
  const { ALERT_INDEX, ALERT_COLLECTION } = require(path.join(rootDir, 'src', 'database', 'services', 'alertHistory.js'));
  const { DEFAULT_RETENTION_SECONDS } = require(path.join(rootDir, 'src', 'database', 'services', 'retentionPolicy.js'));

  const indexes = [
    ...indexesDeclaredInModels(rootDir, collectionByFile),
    ...TIME_SERIES_INDEXES.map((def) => ({
      collection: telemetryCollection,
      name: def.name,
      key: { ...def.key },
      declaredIn: 'src/database/indexes/timeSeriesIndexes.js'
    })),
    {
      collection: ALERT_COLLECTION,
      name: ALERT_INDEX.name,
      key: { ...ALERT_INDEX.key },
      declaredIn: 'src/database/services/alertHistory.js'
    }
  ];

  const envText = fs.readFileSync(path.join(rootDir, '.env.example'), 'utf8');
  const testFiles = listFiles(path.join(rootDir, 'tests'));

  return {
    branch: git(rootDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
    headHash: git(rootDir, ['log', '-1', '--format=%h']),
    headDate: git(rootDir, ['log', '-1', '--format=%ad', '--date=short']),
    headSubject: git(rootDir, ['log', '-1', '--format=%s']),
    author: git(rootDir, ['log', '-1', '--format=%an']),
    myAuthor: AUTHOR_EMAIL,
    totalCommits: Number(git(rootDir, ['rev-list', '--count', 'HEAD'])),
    commitCount: mine.length,
    distinctCommitDays: new Set(mine).size,
    testFiles: testFiles.length,
    testSuiteFiles: testFiles.filter((f) => f.endsWith('.test.js')).length,
    tests: options.testSummary || null,
    databaseFiles: listFiles(path.join(rootDir, 'src', 'database')).length,
    collections: modelCollections,
    indexes,
    scripts: Object.keys(pkg.scripts || {}),
    dependencies: { dependencies: pkg.dependencies || {}, devDependencies: pkg.devDependencies || {} },
    retentionDefaultSeconds: DEFAULT_RETENTION_SECONDS,
    envVars: parseEnvExample(envText)
  };
}

function cell(value) {
  return String(value).replace(/\|/g, '\\|');
}

/** Markdown: a summary table, then the collection, index, script and variable names. */
function renderCertificationMarkdown(facts) {
  const t = facts.tests;
  const testText = t
    ? `${t.tests} total, ${t.pass} pass, ${t.fail} fail, ${t.skipped} skipped`
    : 'not supplied (run with --test-log=<file>)';
  const deps = Object.entries(facts.dependencies.dependencies).map(([n, v]) => `${n} ${v}`).join(', ') || 'none';
  const devDeps = Object.entries(facts.dependencies.devDependencies).map(([n, v]) => `${n} ${v}`).join(', ') || 'none';
  const lines = [
    '# Branch certification facts',
    '',
    '| Item | Value |',
    '| --- | --- |',
    `| Branch | ${cell(facts.branch)} |`,
    `| Head commit | ${cell(facts.headHash)} (${cell(facts.headDate)}) |`,
    `| Head subject | ${cell(facts.headSubject)} |`,
    `| Commits on this branch | ${facts.totalCommits} |`,
    `| Commits by ${cell(facts.myAuthor)} | ${facts.commitCount} |`,
    `| Distinct committing days | ${facts.distinctCommitDays} |`,
    `| Files under tests/ | ${facts.testFiles} |`,
    `| Test suite files (*.test.js) | ${facts.testSuiteFiles} |`,
    `| Tests | ${cell(testText)} |`,
    `| Files under src/database | ${facts.databaseFiles} |`,
    `| Collections | ${facts.collections.length} |`,
    `| Indexes | ${facts.indexes.length} |`,
    `| Scripts in package.json | ${facts.scripts.length} |`,
    `| Dependencies | ${cell(deps)} |`,
    `| Dev dependencies | ${cell(devDeps)} |`,
    `| Default retention (seconds) | ${facts.retentionDefaultSeconds} |`,
    `| Environment variables in .env.example | ${facts.envVars.length} |`,
    '',
    '## Collections',
    ...facts.collections.map((c) => `- ${c.collection} (declared in ${c.file})`),
    '',
    '## Indexes',
    ...facts.indexes.map((i) => `- ${i.collection}: ${i.name} ${JSON.stringify(i.key)} (declared in ${i.declaredIn})`),
    '',
    '## Scripts',
    facts.scripts.join(', '),
    '',
    '## Environment variables',
    ...facts.envVars.map((v) => (v.commented ? `- ${v.name} (commented, default ${v.defaultValue})` : `- ${v.name}`))
  ];
  return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
  try {
    const logArg = argv.find((a) => a.startsWith(TEST_LOG_FLAG));
    const testSummary = logArg
      ? parseTestSummary(fs.readFileSync(logArg.slice(TEST_LOG_FLAG.length), 'utf8'))
      : null;
    const facts = collectCertificationFacts(ROOT_DIR, { testSummary });
    process.stdout.write(`${renderCertificationMarkdown(facts)}\n`);
  } catch (err) {
    process.stderr.write(`branchCertification failed: ${err.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  AUTHOR_EMAIL,
  ROOT_DIR,
  collectCertificationFacts,
  renderCertificationMarkdown,
  parseEnvExample,
  parseKey,
  parseTestSummary,
  main
};

if (require.main === module) main();
