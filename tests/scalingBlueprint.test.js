'use strict';

/**
 * Checks for the Day 20 blueprint: docker/mongo-replica-set.yml and docs/DATABASE_SCALING.md.
 *
 * These tests read the two files as text. They do not start Docker or MongoDB, and they
 * do not need a YAML library: the compose file uses a plain, fixed layout that the
 * checks below match line by line.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { WRITE_PROFILES } = require('../src/database/services/writeOptimizer');

const ROOT = path.join(__dirname, '..');
const COMPOSE_PATH = path.join(ROOT, 'docker', 'mongo-replica-set.yml');
const DOC_PATH = path.join(ROOT, 'docs', 'DATABASE_SCALING.md');

const compose = fs.readFileSync(COMPOSE_PATH, 'utf8');
const doc = fs.readFileSync(DOC_PATH, 'utf8');

/** Splits the services block into { name, body } chunks, one per service. */
function parseServices(text) {
  const servicesStart = text.indexOf('\nservices:\n');
  assert.notEqual(servicesStart, -1, 'compose file must have a services: block');
  const afterServices = text.slice(servicesStart + '\nservices:\n'.length);
  const volumesStart = afterServices.search(/^volumes:/m);
  const block = volumesStart === -1 ? afterServices : afterServices.slice(0, volumesStart);
  const services = [];
  const parts = block.split(/^  (\w+):\n/m);
  // parts: [before, name1, body1, name2, body2, ...]
  for (let i = 1; i < parts.length; i += 2) {
    services.push({ name: parts[i], body: parts[i + 1] });
  }
  return services;
}

const services = parseServices(compose);

test('compose: top-level name and exactly three mongo members', () => {
  assert.match(compose, /^name: nexusflow-mongo-rs$/m);
  assert.deepEqual(services.map((s) => s.name), ['mongo1', 'mongo2', 'mongo3']);
});

test('compose: every member uses the same pinned image and joins replica set rs0', () => {
  for (const s of services) {
    assert.match(s.body, /image: mongo:7\.0\b/, `${s.name} image`);
    assert.match(s.body, /command: \["mongod", "--replSet", "rs0", "--bind_ip_all", "--port", "\d+"\]/, `${s.name} command`);
  }
});

test('compose: each member has its own port, and host port equals container port on 127.0.0.1', () => {
  const containerPorts = [];
  for (const s of services) {
    const cmdPort = s.body.match(/"--port", "(\d+)"/)[1];
    const mapping = s.body.match(/"127\.0\.0\.1:(\d+):(\d+)"/);
    assert.ok(mapping, `${s.name} must bind its port to 127.0.0.1`);
    assert.equal(mapping[1], mapping[2], `${s.name} host and container port must match`);
    assert.equal(mapping[2], cmdPort, `${s.name} mapped port must match --port`);
    containerPorts.push(cmdPort);
  }
  assert.equal(new Set(containerPorts).size, 3, 'member ports must be distinct');
});

test('compose: each member has its own data volume and the volume is declared', () => {
  for (const s of services) {
    const vol = s.body.match(/- (mongo\d+-data):\/data\/db/);
    assert.ok(vol, `${s.name} needs a data volume`);
    assert.match(compose, new RegExp(`^  ${vol[1]}:$`, 'm'), `${vol[1]} must be declared under volumes:`);
  }
});

test('compose: no credentials or secrets in the file', () => {
  assert.doesNotMatch(compose, /PASSWORD|MONGO_INITDB|SECRET|TOKEN/i);
  assert.doesNotMatch(compose, /mongodb(\+srv)?:\/\/[^\s/]*@/i);
});

test('doc: rs.initiate lists the same three members and ports as the compose file', () => {
  const init = doc.match(/rs\.initiate\(\{_id: 'rs0', members: \[(.+?)\]\}\)/);
  assert.ok(init, 'doc must show the rs.initiate command');
  const hosts = [...init[1].matchAll(/host: '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(hosts, ['mongo1:27017', 'mongo2:27018', 'mongo3:27019']);
  const ports = services.map((s) => s.body.match(/"--port", "(\d+)"/)[1]);
  assert.deepEqual(hosts.map((h) => h.split(':')[1]), ports);
});

test('doc: the example MONGODB_URI names the same members and the replica set rs0', () => {
  const uri = doc.match(/MONGODB_URI=(mongodb:\/\/[^\s`]+)/);
  assert.ok(uri, 'doc must show a MONGODB_URI example');
  assert.equal(uri[1], 'mongodb://mongo1:27017,mongo2:27018,mongo3:27019/nexusflow?replicaSet=rs0');
});

test('doc: no connection string with a username or password', () => {
  assert.doesNotMatch(doc, /mongodb(\+srv)?:\/\/[^\s/]*:[^\s/]*@/i);
});

test('doc: write profile names and their write concern match writeOptimizer', () => {
  assert.deepEqual(Object.keys(WRITE_PROFILES), ['buffered', 'durable']);
  assert.deepEqual({ ...WRITE_PROFILES.buffered }, { w: 1, j: false });
  assert.deepEqual({ ...WRITE_PROFILES.durable }, { w: 'majority', j: true });
  assert.match(doc, /`buffered` \(default\): `\{ w: 1, j: false \}`/);
  assert.match(doc, /`durable`: `\{ w: 'majority', j: true \}`/);
  assert.match(doc, /TELEMETRY_WRITE_PROFILE/);
});

test('doc: sharding section names the metaField shard key and the sources', () => {
  assert.match(doc, /Stage 3: sharded cluster/);
  assert.match(doc, /'metadata\.deviceId'/);
  assert.match(doc, /timeseries: \{ timeField: 'timestamp', metaField: 'metadata', granularity: 'seconds' \}/);
  assert.match(doc, /https:\/\/www\.mongodb\.com\/docs\/v7\.0\/core\/timeseries\/timeseries-shard-collection\//);
});

test('doc: states that the failover path was not run in this repository', () => {
  assert.match(doc, /Failover has not been tested in this repository/);
});
