'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { app, defaultRateLimiter } = require('../../src/server');
const { defaultRuleEvaluator } = require('../../src/core/ruleEvaluator');
const { defaultRuleStore } = require('../../src/core/ruleStore');
const { defaultAuditLogger } = require('../../src/core/auditLogger');
const { defaultRuleParser } = require('../../src/core/ruleParser');

/**
 * NexusFlow High-Concurrency Regression & Load Stress Test Suite
 * Simulates a concurrent fleet of IoT devices streaming telemetry through:
 *  - OWASP security sanitization middleware
 *  - O(1) Token Bucket rate limiter (validating 429 isolation for flooding devices)
 *  - Live multi-rule AST evaluation (linear, moving-average, derivative, FSM)
 *  - Execution audit tracer and latency SLA verification
 */

let server = null;
let port = 0;
const agent = new http.Agent({ keepAlive: true, maxSockets: 100 });

const DEPLOYED_RULE_IDS = [];

function postJson(path, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        agent,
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

function buildStressRules(ruleCount = 20) {
  const sensorTypes = ['temperature', 'pressure', 'vibration', 'humidity'];
  const asts = [];

  for (let i = 1; i <= ruleCount; i++) {
    const ruleId = `stress_rule_${i}`;
    const sensorType = sensorTypes[i % sensorTypes.length];
    const deviceId = `fleet-device-${(i % 20) + 1}`;

    const graph = {
      id: ruleId,
      name: `Load Stress Pipeline ${i}`,
      nodes: [
        { id: `src_${i}`, type: 'sourceNode', data: { deviceId, sensorType } },
        { id: `tf_${i}`, type: 'transformNode', data: { operation: 'moving-average', windowSize: 4 } },
        { id: `cond_${i}`, type: 'conditionNode', data: { operator: '>', threshold: 75 } },
        { id: `act_${i}`, type: 'actionNode', data: { actionType: 'alert', cooldownSeconds: 0, priority: 'high' } },
      ],
      edges: [
        { id: `e1_${i}`, source: `src_${i}`, target: `tf_${i}` },
        { id: `e2_${i}`, source: `tf_${i}`, target: `cond_${i}` },
        { id: `e3_${i}`, source: `cond_${i}`, target: `act_${i}` },
      ],
    };

    asts.push(defaultRuleParser.parse(graph));
  }

  return asts;
}

test.before(async () => {
  defaultRateLimiter.reset();
  defaultAuditLogger.clear();

  // Increase global bucket ceiling for high-concurrency stress waves
  defaultRateLimiter.globalCapacity = 5000;
  defaultRateLimiter.globalBucket.capacity = 5000;
  defaultRateLimiter.globalBucket.tokens = 5000;

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve();
    });
  });

  const asts = buildStressRules(20);
  for (const ast of asts) {
    defaultRuleEvaluator.registerRule(ast);
    DEPLOYED_RULE_IDS.push(ast.ruleId);
  }
});

test.after(async () => {
  for (const id of DEPLOYED_RULE_IDS) {
    defaultRuleEvaluator.unregisterRule(id);
    defaultRuleStore.deleteRule(id);
  }
  agent.destroy();
  defaultRateLimiter.reset();
  defaultAuditLogger.clear();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Load Test: sustains 200 concurrent HTTP telemetry requests across 20 rules with zero 500 errors', async () => {
  const sensorTypes = ['temperature', 'pressure', 'vibration', 'humidity'];
  const totalRequests = 200;
  const concurrencyBatch = 10;

  // Warm up keep-alive sockets before measuring latency percentiles
  await postJson('/api/telemetry/ingest', { deviceId: 'warmup-dev', sensorType: 'temperature', value: 25 });

  let acceptedCount = 0;
  let throttledCount = 0;
  let serverErrorCount = 0;
  const latenciesMs = [];

  const startOverall = process.hrtime.bigint();

  for (let offset = 0; offset < totalRequests; offset += concurrencyBatch) {
    const batch = [];
    for (let j = 0; j < concurrencyBatch; j++) {
      const idx = offset + j;
      const deviceId = `fleet-device-${(idx % 20) + 1}`;
      const sensorType = sensorTypes[idx % sensorTypes.length];
      const value = idx % 4 === 0 ? 92.5 : 42.0;

      const t0 = process.hrtime.bigint();
      batch.push(
        postJson('/api/telemetry/ingest', {
          deviceId,
          sensorType,
          value,
          unit: 'standard',
        }).then((res) => {
          const dt = Number(process.hrtime.bigint() - t0) / 1e6;
          latenciesMs.push(dt);
          if (res.status === 202) acceptedCount += 1;
          else if (res.status === 429) throttledCount += 1;
          else if (res.status >= 500) serverErrorCount += 1;
        })
      );
    }
    await Promise.all(batch);
  }

  const totalTimeMs = Number(process.hrtime.bigint() - startOverall) / 1e6;
  latenciesMs.sort((a, b) => a - b);
  const p95Ms = latenciesMs[Math.floor(latenciesMs.length * 0.95)];

  assert.equal(serverErrorCount, 0, 'Zero 5xx server errors allowed under concurrent load');
  assert.equal(throttledCount, 0, 'Healthy fleet devices within burst quota should not be throttled');
  assert.equal(acceptedCount, totalRequests);
  assert.ok(p95Ms < 1500, `Expected HTTP p95 latency < 1500ms under concurrency, got ${p95Ms.toFixed(2)}ms`);
  assert.ok(totalTimeMs < 15000, `Expected 200 requests to finish within 15s, took ${totalTimeMs.toFixed(1)}ms`);
});

test('Stress Test: rogue flooding device triggers 429 throttling without starving healthy fleet devices', async () => {
  const rogueDeviceId = 'rogue-flooder-999';
  const healthyDeviceId = 'healthy-sensor-777';

  // Freeze time-based refill on rogue bucket so burst assertion is deterministic across CPU speeds
  const rogueBucket = defaultRateLimiter.getDeviceBucket(rogueDeviceId);
  rogueBucket.tokens = 60;
  rogueBucket.lastRefillTime = Date.now() + 60000;

  // Fire 85 concurrent burst requests from rogue device (burst capacity = 60)
  const floodRequests = [];
  for (let i = 0; i < 85; i++) {
    floodRequests.push(
      postJson('/api/telemetry/ingest', {
        deviceId: rogueDeviceId,
        sensorType: 'vibration',
        value: 11.2,
      })
    );
  }

  const responses = await Promise.all(floodRequests);
  let rogueAccepted = 0;
  let rogueThrottled = 0;

  for (const res of responses) {
    if (res.status === 202) rogueAccepted += 1;
    else if (res.status === 429) rogueThrottled += 1;
  }

  assert.equal(rogueAccepted, 60, `Expected exactly 60 accepted bursts, got ${rogueAccepted}`);
  assert.equal(rogueThrottled, 25, `Expected 25 throttled 429 responses, got ${rogueThrottled}`);

  // Healthy device must still ingest immediately with 202
  const healthyRes = await postJson('/api/telemetry/ingest', {
    deviceId: healthyDeviceId,
    sensorType: 'temperature',
    value: 36.5,
  });
  assert.equal(healthyRes.status, 202);
});

test('Memory Stability: heap delta remains tightly bounded during continuous rule evaluation', async () => {
  const initialHeapMb = process.memoryUsage().heapUsed / (1024 * 1024);

  for (let i = 0; i < 2000; i++) {
    defaultRuleEvaluator.evaluate({
      deviceId: `fleet-device-${(i % 20) + 1}`,
      sensorType: 'temperature',
      value: 50 + (i % 50),
    });
  }

  const finalHeapMb = process.memoryUsage().heapUsed / (1024 * 1024);
  const heapDeltaMb = finalHeapMb - initialHeapMb;

  assert.ok(heapDeltaMb < 25, `Unexpected heap growth: +${heapDeltaMb.toFixed(2)} MB across 2000 evaluations`);
});
