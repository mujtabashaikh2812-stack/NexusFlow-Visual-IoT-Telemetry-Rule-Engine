'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { app, defaultRateLimiter, processTelemetryReading, gracefulShutdown } = require('../src/server');
const { defaultRuleEvaluator } = require('../src/core/ruleEvaluator');
const { defaultRuleStore } = require('../src/core/ruleStore');
const { defaultAuditLogger } = require('../src/core/auditLogger');
const { defaultRuleParser } = require('../src/core/ruleParser');

let server = null;
let baseUrl = '';

function postJson(path, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      `${baseUrl}${path}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(data) });
          } catch (_) {
            resolve({ status: res.statusCode, data });
          }
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

test.before(async () => {
  defaultRateLimiter.reset();
  defaultAuditLogger.clear();

  const ast = defaultRuleParser.parse({
    id: 'batch_test_rule',
    name: 'Batch Ingestion Test Rule',
    nodes: [
      { id: 's1', type: 'sourceNode', data: { deviceId: 'batch-sensor-1', sensorType: 'temperature' } },
      { id: 'c1', type: 'conditionNode', data: { operator: '>', threshold: 80 } },
      { id: 'a1', type: 'actionNode', data: { actionType: 'alert', cooldownSeconds: 0, priority: 'high' } },
    ],
    edges: [
      { id: 'e1', source: 's1', target: 'c1' },
      { id: 'e2', source: 'c1', target: 'a1' },
    ],
  });
  defaultRuleEvaluator.registerRule(ast);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  defaultRuleEvaluator.unregisterRule('batch_test_rule');
  defaultRuleStore.deleteRule('batch_test_rule');
  defaultRateLimiter.reset();
  defaultAuditLogger.clear();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('POST /api/telemetry/batch: ingests multi-sensor reading batch and evaluates active rules', async () => {
  const res = await postJson('/api/telemetry/batch', {
    readings: [
      { deviceId: 'batch-sensor-1', sensorType: 'temperature', value: 45 },
      { deviceId: 'batch-sensor-1', sensorType: 'temperature', value: 88 },
      { deviceId: 'batch-sensor-2', sensorType: 'pressure', value: 112 },
    ],
  });

  assert.equal(res.status, 202);
  assert.equal(res.data.status, 'accepted');
  assert.equal(res.data.totalReceived, 3);
  assert.equal(res.data.acceptedCount, 3);
  assert.equal(res.data.rejectedCount, 0);
  assert.equal(res.data.alertsTriggered, 1);
  assert.equal(res.data.alerts[0].ruleId, 'batch_test_rule');
  assert.ok(typeof res.data.processingTimeMs === 'number');
});

test('POST /api/telemetry/batch: handles partial invalid items cleanly in mixed batch', async () => {
  const res = await postJson('/api/telemetry/batch', {
    readings: [
      { deviceId: 'batch-sensor-1', sensorType: 'temperature', value: 50 },
      { sensorType: 'temperature', value: 70 }, // missing deviceId
      { deviceId: 'batch-sensor-1', sensorType: 'temperature', value: 'not-a-number' }, // non-numeric
    ],
  });

  assert.equal(res.status, 202);
  assert.equal(res.data.totalReceived, 3);
  assert.equal(res.data.acceptedCount, 1);
  assert.equal(res.data.rejectedCount, 2);
  assert.equal(res.data.errors.length, 2);
});

test('POST /api/telemetry/batch: rejects empty batch and oversized batch (>500)', async () => {
  const emptyRes = await postJson('/api/telemetry/batch', { readings: [] });
  assert.equal(emptyRes.status, 400);
  assert.equal(emptyRes.data.error, 'BAD_REQUEST');

  const oversized = Array.from({ length: 501 }, (_, i) => ({
    deviceId: `dev-${i}`,
    value: i,
  }));
  const bigRes = await postJson('/api/telemetry/batch', { readings: oversized });
  assert.equal(bigRes.status, 400);
  assert.equal(bigRes.data.error, 'BATCH_TOO_LARGE');
});

test('processTelemetryReading: rejects non-finite NaN telemetry values cleanly', () => {
  assert.throws(
    () => processTelemetryReading({ deviceId: 'd1', value: 'NaN' }),
    /must be a finite number/
  );
});

test('gracefulShutdown: returns clean closure summary without throwing', async () => {
  const result = await gracefulShutdown('SIGTERM');
  assert.equal(result.signal, 'SIGTERM');
  assert.equal(result.closed, true);
});
