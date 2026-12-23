'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DOC = path.join(ROOT, 'docs', 'DAY22_CERTIFICATION.md');
const ROWS = path.join(ROOT, 'docs', 'SPRINT_PROGRESS.md');
const SETUP = path.join(ROOT, 'NEXUSFLOW_DB_SETUP.md');
const BRANCH = 'dev-kuldeep';
const MERGE_LINE = 'git merge --no-ff origin/dev-kuldeep -m "merge: integrate persistence pod into main for v1.0.0"';
const ROLLBACK_LINE = 'git merge --abort';

const cert = require(path.join(ROOT, 'tools', 'branchCertification.js'));

function readDoc() {
  return fs.readFileSync(DOC, 'utf8');
}

function git(args) {
  return execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function gitSucceeds(args) {
  try {
    execFileSync('git', ['-C', ROOT, ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

/** The text after the "## Limitations" heading, up to the next heading. */
function limitationsSection(doc) {
  const m = doc.match(/^## (?:i\.? )?Known limitations[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  assert.ok(m, 'docs/DAY22_CERTIFICATION.md needs a "Known limitations" section');
  return m[1];
}

/** Test totals for row 22 of the sprint table, taken from its Tests cell. */
function row22Tests() {
  const line = fs.readFileSync(ROWS, 'utf8').split(/\r?\n/).find((l) => /^\| 22 \|/.test(l));
  assert.ok(line, 'SPRINT_PROGRESS.md needs a row for day 22');
  const cells = line.split('|').map((c) => c.trim());
  // cells: ['', '22', date, commit, files, tests, requirement, '']
  return Number(cells[5]);
}

test('certification document exists and is not empty', () => {
  assert.ok(fs.existsSync(DOC), 'docs/DAY22_CERTIFICATION.md is missing');
  assert.ok(readDoc().trim().length > 500, 'certification document is too short');
});

test('document names every collection declared under src/database/models', () => {
  const doc = readDoc();
  const facts = cert.collectCertificationFacts(ROOT);
  assert.ok(facts.collections.length >= 4, 'expected the four model collections');
  for (const { collection } of facts.collections) {
    assert.ok(doc.includes(collection), `document does not mention collection ${collection}`);
  }
});

test('document names the branch and a head hash that exists in this branch history', () => {
  const doc = readDoc();
  assert.ok(doc.includes(BRANCH), `document does not mention ${BRANCH}`);
  const m = doc.match(/Head commit[^\n]*?\b([0-9a-f]{7,40})\b/);
  assert.ok(m, 'document needs a "Head commit" line with a short hash');
  const hash = m[1];
  assert.ok(gitSucceeds(['cat-file', '-e', `${hash}^{commit}`]), `head hash ${hash} is not a commit in this repository`);
  assert.ok(
    gitSucceeds(['merge-base', '--is-ancestor', hash, 'HEAD']),
    `head hash ${hash} is not an ancestor of HEAD`
  );
});

test('document has the exact merge command and the rollback line', () => {
  const doc = readDoc();
  assert.ok(doc.includes(MERGE_LINE), 'merge command line is missing or changed');
  assert.ok(doc.includes(ROLLBACK_LINE), 'rollback line is missing');
});

test('document says the merge has not been performed', () => {
  assert.ok(readDoc().includes('merge has not been performed'), 'missing the phrase "merge has not been performed"');
});

test('limitations section names the production cluster caveat', () => {
  const section = limitationsSection(readDoc());
  assert.ok(section.includes('production cluster'), 'limitations must say the numbers are not from a production cluster');
});

test('document has no database product names and no placeholder words', () => {
  const doc = readDoc();
  for (const word of ['postgres', 'mysql', 'sqlite']) {
    assert.equal(doc.toLowerCase().includes(word), false, `document mentions ${word}`);
  }
  assert.equal(/\b(TBD|TODO)\b/i.test(doc), false, 'document contains a placeholder word');
});

test('document and test file are plain ASCII', () => {
  const ascii = /^[\x00-\x7F]*$/;
  assert.ok(ascii.test(readDoc()), 'docs/DAY22_CERTIFICATION.md contains non-ASCII characters');
  assert.ok(ascii.test(fs.readFileSync(__filename, 'utf8')), 'tests/certification.test.js contains non-ASCII characters');
});

test('row 22 test count is at least 323 and matches the document', () => {
  const doc = readDoc();
  const m = doc.match(/\|\s*Tests passing\s*\|\s*(\d+)\s*\|/);
  assert.ok(m, 'document summary table needs a "Tests passing" row');
  const rowCount = row22Tests();
  assert.ok(rowCount >= 323, `row 22 tests must be at least 323, got ${rowCount}`);
  assert.equal(rowCount, Number(m[1]), 'row 22 tests and the document "Tests passing" figure differ');
});

test('certify script is registered exactly and the eleven original scripts remain', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.certify, 'node tools/branchCertification.js');
  const original = [
    'test', 'test:db', 'test:suite', 'smoke:db', 'bench:ingest', 'audit:ingest',
    'bench:compression', 'verify:alerts', 'verify:health', 'seed:fleet', 'seed:rules'
  ];
  for (const name of original) assert.ok(pkg.scripts[name], `script ${name} is missing`);
});

test('setup guide points at the certification document and the certify script', () => {
  const setup = fs.readFileSync(SETUP, 'utf8');
  assert.ok(setup.includes('docs/DAY22_CERTIFICATION.md'), 'setup guide does not link the certification document');
  assert.ok(setup.includes('npm run certify'), 'setup guide does not mention npm run certify');
});

test('branch certification helpers parse saved test output and env names', () => {
  const summary = cert.parseTestSummary('# tests 5\n# suites 1\n# pass 4\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n');
  assert.deepEqual(summary, { tests: 5, pass: 4, fail: 0, skipped: 1 });
  assert.equal(cert.parseTestSummary(undefined), null);

  const env = cert.parseEnvExample('MONGODB_URI=\n# ALERT_COOLDOWN_MS=300000\n# ALERT_SECRET_TOKEN=abc\nNODE_ENV=test\n');
  const byName = Object.fromEntries(env.map((v) => [v.name, v]));
  assert.equal(byName.MONGODB_URI.commented, false);
  assert.equal(byName.ALERT_COOLDOWN_MS.defaultValue, '300000');
  assert.equal(byName.ALERT_SECRET_TOKEN.defaultValue, '(not shown)');
  assert.equal(cert.parseKey('{ deviceId: 1, timestamp: -1 }').timestamp, -1);
});
