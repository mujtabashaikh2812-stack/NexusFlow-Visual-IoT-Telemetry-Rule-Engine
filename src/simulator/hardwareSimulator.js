'use strict';

const http = require('http');

/**
 * NexusFlow Synthetic Hardware Sensor Simulator
 * Generates realistic multi-device industrial telemetry streams (Turbine temperature,
 * shaft vibration, boiler pressure) with device fleet metadata (battery, RSSI, status)
 * and streams readings to the NexusFlow HTTP ingestion gateway.
 */

const DEFAULT_FLEET = [
  {
    deviceId: 'Turbine-01',
    sensorType: 'temperature',
    unit: 'C',
    baseline: 74,
    amplitude: 16,
    batteryLevel: 94,
    rssi: -52,
  },
  {
    deviceId: 'Turbine-01',
    sensorType: 'vibration',
    unit: 'mm/s',
    baseline: 5.5,
    amplitude: 6.2,
    batteryLevel: 94,
    rssi: -52,
  },
  {
    deviceId: 'Boiler-East-02',
    sensorType: 'pressure',
    unit: 'PSI',
    baseline: 98,
    amplitude: 18,
    batteryLevel: 87,
    rssi: -61,
  },
  {
    deviceId: 'Compressor-West-03',
    sensorType: 'temperature',
    unit: 'C',
    baseline: 68,
    amplitude: 12,
    batteryLevel: 91,
    rssi: -58,
  },
];

class HardwareSimulator {
  /**
   * @param {Object} [options]
   * @param {Array<Object>} [options.fleet] - Sensor profile list
   * @param {string} [options.targetUrl='http://127.0.0.1:4000'] - Gateway base URL
   * @param {number} [options.intervalMs=1000] - Tick emission interval in ms
   */
  constructor(options = {}) {
    this.fleet = Array.isArray(options.fleet) && options.fleet.length > 0
      ? options.fleet
      : DEFAULT_FLEET;
    this.targetUrl = (options.targetUrl || 'http://127.0.0.1:4000').replace(/\/$/, '');
    this.intervalMs = Math.max(100, options.intervalMs || 1000);
    this.tickCount = 0;
    this.timer = null;
  }

  /**
   * Generates one reading batch across the configured hardware fleet using smooth
   * sinusoidal waves plus micro-noise and periodic anomaly spikes.
   * @returns {Array<Object>}
   */
  generateBatch() {
    this.tickCount += 1;
    const nowIso = new Date().toISOString();
    const isAnomalyTick = this.tickCount % 8 === 0;

    return this.fleet.map((profile, idx) => {
      const phase = (this.tickCount * 0.45) + idx * 1.1;
      const wave = Math.sin(phase) * (profile.amplitude * 0.65);
      const jitter = (Math.random() - 0.5) * (profile.amplitude * 0.2);
      const spike = isAnomalyTick && idx === 0 ? profile.amplitude * 0.9 : 0;

      const value = Math.round((profile.baseline + wave + jitter + spike) * 100) / 100;

      return {
        deviceId: profile.deviceId,
        sensorType: profile.sensorType,
        value,
        unit: profile.unit,
        timestamp: nowIso,
        status: 'online',
        batteryLevel: profile.batteryLevel,
        rssi: profile.rssi,
      };
    });
  }

  /**
   * Posts JSON payload to the NexusFlow gateway.
   */
  async postJson(path, body) {
    const url = new URL(`${this.targetUrl}${path}`);
    const payload = JSON.stringify(body);

    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port || 80,
          path: url.pathname,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
          timeout: 3000,
        },
        (res) => {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            try {
              resolve({ status: res.statusCode, data: JSON.parse(raw) });
            } catch (_) {
              resolve({ status: res.statusCode, data: raw });
            }
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('Simulator HTTP request timeout')));
      req.write(payload);
      req.end();
    });
  }

  async ensureDemoRuleDeployed() {
    const demoRule = {
      id: 'sim_turbine_overheat',
      name: 'Turbine Overheat Monitor',
      nodes: [
        { id: 'src_temp', type: 'sourceNode', data: { deviceId: 'Turbine-01', sensorType: 'temperature' } },
        { id: 'cond_temp', type: 'conditionNode', data: { operator: '>', threshold: 82 } },
        {
          id: 'act_temp',
          type: 'actionNode',
          data: {
            actionType: 'alert',
            priority: 'critical',
            cooldownSeconds: 5,
            template: 'Turbine Overheat on {deviceId}: {value}C',
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'src_temp', target: 'cond_temp' },
        { id: 'e2', source: 'cond_temp', target: 'act_temp' },
      ],
    };

    try {
      await this.postJson('/api/rules/deploy', demoRule);
    } catch (_) {
      // Ignore if backend is starting up
    }
  }

  start() {
    if (this.timer) return;
    this.ensureDemoRuleDeployed();

    const tick = async () => {
      const readings = this.generateBatch();
      try {
        const res = await this.postJson('/api/telemetry/batch', { readings });
        const alerts = res.data && res.data.alertsTriggered ? res.data.alertsTriggered : 0;
        console.log(
          `[Simulator] Tick #${this.tickCount}: sent ${readings.length} readings (HTTP ${res.status}, alerts: ${alerts})`
        );
      } catch (err) {
        console.error(`[Simulator] Failed to reach ${this.targetUrl}:`, err.message);
      }
    };

    tick();
    this.timer = setInterval(tick, this.intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

if (require.main === module) {
  const targetUrl = process.env.NEXUSFLOW_URL || 'http://127.0.0.1:4000';
  const intervalMs = parseInt(process.env.SIMULATOR_INTERVAL_MS, 10) || 1000;
  const simulator = new HardwareSimulator({ targetUrl, intervalMs });
  console.log(`[Simulator] Streaming hardware telemetry to ${targetUrl} every ${intervalMs}ms...`);
  simulator.start();

  const cleanup = () => {
    simulator.stop();
    process.exit(0);
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}

module.exports = {
  DEFAULT_FLEET,
  HardwareSimulator,
};
