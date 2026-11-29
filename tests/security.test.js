'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const {
  inspectPayloadSafety,
  sanitizeString,
  sanitizeValue,
  getSecurityStats,
  resetSecurityStats,
} = require('../src/middleware/security');
const { app } = require('../src/server');

let serverInstance = null;
let baseUrl = '';

function httpRequest(method, path, rawBody = null) {
  return new Promise((resolve, reject) => {
    const payload = typeof rawBody === 'string'
      ? rawBody
      : (rawBody ? JSON.stringify(rawBody) : null);

    const headers = payload
      ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
      : {};

    const req = http.request(`${baseUrl}${path}`, { method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(data), headers: res.headers });
        } catch (_) {
          resolve({ status: res.statusCode, data, headers: res.headers });
        }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test.before(async () => {
  resetSecurityStats();
  await new Promise((resolve) => {
    serverInstance = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${serverInstance.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  resetSecurityStats();
  if (serverInstance) {
    await new Promise((resolve) => serverInstance.close(resolve));
  }
});

test('Security: inspectPayloadSafety detects JSON-parsed __proto__, constructor, and prototype keys', () => {
  const polluted = JSON.parse('{"name":"rule1","__proto__":{"isAdmin":true}}');
  const res1 = inspectPayloadSafety(polluted);
  assert.equal(res1.safe, false);
  assert.equal(res1.violation, 'PROTOTYPE_POLLUTION');
  assert.equal(res1.key, '__proto__');

  const res2 = inspectPayloadSafety({ nested: [{ constructor: { prototype: {} } }] });
  assert.equal(res2.safe, false);
  assert.equal(res2.violation, 'PROTOTYPE_POLLUTION');
  assert.equal(res2.key, 'constructor');

  // Verify clean nested graph passes
  const clean = inspectPayloadSafety({ nodes: [{ id: 'n1', data: { operator: '>', threshold: 80 } }] });
  assert.equal(clean.safe, true);
});

test('Security: inspectPayloadSafety rejects payloads exceeding max JSON depth', () => {
  let deep = { value: 1 };
  for (let i = 0; i < 25; i++) {
    deep = { child: deep };
  }
  const check = inspectPayloadSafety(deep, 20);
  assert.equal(check.safe, false);
  assert.equal(check.violation, 'MAX_DEPTH_EXCEEDED');
});

test('Security: sanitizeString neutralizes XSS vectors while preserving rule math operators', () => {
  const malicious = 'Turbine Alert <script>alert("xss")</script> javascript:void(0) onerror=steal()';
  const cleaned = sanitizeString(malicious);
  assert.equal(cleaned.modified, true);
  assert.ok(!cleaned.value.includes('<script>'));
  assert.ok(!cleaned.value.includes('javascript:'));
  assert.ok(!cleaned.value.includes('onerror='));

  // Mathematical condition expressions must remain intact!
  const mathRule = sanitizeValue({ operator: '>=', expression: 'temp > 85 && pressure <= 120' });
  assert.equal(mathRule.operator, '>=');
  assert.equal(mathRule.expression, 'temp > 85 && pressure <= 120');
});

test('HTTP Integration: enforces OWASP security headers and strips X-Powered-By', async () => {
  const res = await httpRequest('GET', '/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.headers['x-powered-by'], undefined);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['referrer-policy'], 'strict-origin-when-cross-origin');
  assert.ok(res.headers['content-security-policy'].includes("default-src 'self'"));
  assert.equal(res.data.subsystems.security, 'online');
});

test('HTTP Integration: blocks prototype pollution payload on /api/rules/validate with 400', async () => {
  const maliciousJson = '{"id":"hack","__proto__":{"polluted":true},"nodes":[],"edges":[]}';
  const res = await httpRequest('POST', '/api/rules/validate', maliciousJson);

  assert.equal(res.status, 400);
  assert.equal(res.data.error, 'SECURITY_VIOLATION');
  assert.equal(res.data.code, 'PROTOTYPE_POLLUTION_DETECTED');
  assert.ok(getSecurityStats().blockedPrototypePollution >= 1);
});

test('HTTP Integration: sanitizes XSS payload in telemetry metadata while accepting reading', async () => {
  const res = await httpRequest('POST', '/api/telemetry/ingest', {
    deviceId: 'sensor-sec-01',
    sensorType: 'temperature<script>fetch("http://evil")</script>',
    value: 42.5,
  });

  assert.equal(res.status, 202);
  assert.equal(res.data.reading.sensorType, 'temperature');
  assert.ok(getSecurityStats().sanitizedStringsCount >= 1);
});

test('GET /api/system/security/stats: reports active OWASP policies and telemetry counts', async () => {
  const res = await httpRequest('GET', '/api/system/security/stats');
  assert.equal(res.status, 200);
  assert.equal(res.data.policies.owaspHeadersEnabled, true);
  assert.equal(res.data.policies.prototypePollutionGuard, true);
  assert.ok(res.data.totalRequestsInspected >= 1);
});
