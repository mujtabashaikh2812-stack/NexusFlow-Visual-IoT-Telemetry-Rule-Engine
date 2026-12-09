'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { HardwareSimulator } = require('../src/simulator/hardwareSimulator');
const { server, defaultRateLimiter } = require('../src/server');
const { defaultRuleEvaluator } = require('../src/core/ruleEvaluator');
const { defaultRuleParser } = require('../src/core/ruleParser');

test('HardwareSimulator: generates valid fleet telemetry with device metadata and spikes', () => {
  const sim = new HardwareSimulator();
  const batches = [];
  for (let i = 0; i < 8; i++) {
    batches.push(sim.generateBatch());
  }

  assert.equal(batches[0].length, 4);
  for (const reading of batches[0]) {
    assert.ok(reading.deviceId);
    assert.ok(reading.sensorType);
    assert.equal(typeof reading.value, 'number');
    assert.equal(reading.status, 'online');
    assert.equal(typeof reading.batteryLevel, 'number');
    assert.equal(typeof reading.rssi, 'number');
  }
});

test('WebSocket UI Bridge (/ws): streams telemetry:stream and rule:triggered events from HTTP ingest', async () => {
  defaultRateLimiter.reset();

  const ast = defaultRuleParser.parse({
    id: 'ws_bridge_test_rule',
    name: 'Raw WS Bridge Rule',
    nodes: [
      { id: 's1', type: 'sourceNode', data: { deviceId: 'Turbine-WS', sensorType: 'temperature' } },
      { id: 'c1', type: 'conditionNode', data: { operator: '>', threshold: 80 } },
      { id: 'a1', type: 'actionNode', data: { actionType: 'alert', cooldownSeconds: 0 } },
    ],
    edges: [
      { id: 'e1', source: 's1', target: 'c1' },
      { id: 'e2', source: 'c1', target: 'a1' },
    ],
  });
  defaultRuleEvaluator.registerRule(ast);

  const srv = await new Promise((resolve) => {
    const s = server.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = srv.address().port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);

  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS connect timeout')), 3000);
      ws.on('open', () => { clearTimeout(t); resolve(); });
      ws.on('error', reject);
    });

    const receivedEvents = [];
    ws.on('message', (raw) => {
      receivedEvents.push(JSON.parse(raw.toString()));
    });

    const sim = new HardwareSimulator({ targetUrl: `http://127.0.0.1:${port}` });
    await sim.postJson('/api/telemetry/ingest', {
      deviceId: 'Turbine-WS',
      sensorType: 'temperature',
      value: 92,
      status: 'online',
      batteryLevel: 95,
      rssi: -50,
    });

    await new Promise((r) => setTimeout(r, 150));

    const telemetryEvt = receivedEvents.find((e) => e.event === 'telemetry:stream');
    const alertEvt = receivedEvents.find((e) => e.event === 'rule:triggered');

    assert.ok(telemetryEvt, 'Expected telemetry:stream event over /ws bridge');
    assert.equal(telemetryEvt.data.deviceId, 'Turbine-WS');
    assert.equal(telemetryEvt.data.batteryLevel, 95);
    assert.ok(alertEvt, 'Expected rule:triggered event over /ws bridge');
    assert.equal(alertEvt.data.ruleId, 'ws_bridge_test_rule');
  } finally {
    ws.close();
    defaultRuleEvaluator.unregisterRule('ws_bridge_test_rule');
    defaultRateLimiter.reset();
    await new Promise((resolve) => srv.close(resolve));
  }
});
