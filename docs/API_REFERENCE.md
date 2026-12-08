# NexusFlow: REST & WebSocket API Reference

> **Base URL (Default):** `http://localhost:4000`  
> **Protocol Support:** HTTP/1.1 JSON REST & Socket.io v4 WebSockets  
> **Security:** OWASP HTTP response headers, Prototype Pollution guard, JSON recursion limit (max depth 20)

---

### 1. System Health, Stats & Security Diagnostics

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Full gateway diagnostic report (`httpServer`, `socketEngine`, `connectionRegistry`, `rateLimiter`, `security`) & memory metrics. |
| `GET` | `/healthz` | Cloud/Docker liveness probe endpoint (mirrors `/api/health`). |
| `GET` | `/api/system/stats` | Returns active operator count, connected devices, and total session counts. |
| `GET` | `/api/system/security/stats` | Returns inspected request counts, blocked prototype-pollution attempts, and sanitized XSS tallies. |
| `GET` | `/api/devices` | Lists all active/known IoT hardware devices tracked in `ConnectionRegistry`. |

---

### 2. Telemetry Ingestion & Rate Limiting

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/telemetry/ingest` | Ingests `{ deviceId, sensorType, value, unit, timestamp }` (`202 Accepted`). Enforces Token Bucket rate limiting (`429`) & backpressure load shedding (`503`), evaluates active AST rules, broadcasts to WebSockets, and logs audit traces. |
| `POST` | `/api/telemetry/batch` | Bulk-ingests up to `500` readings (`{ readings: [...] }` or array) in a single HTTP request with partial-error reporting (`acceptedCount`, `rejectedCount`, `alertsTriggered`). |
| `GET` | `/api/telemetry/rate-limit/stats` | Returns active device buckets, global token headroom, backpressure lag status, and top throttled devices. |
| `POST` | `/api/telemetry/rate-limit/reset` | Resets rate-limit buckets globally or for a specific `{ deviceId }`. |

**Rate Limit Response Headers (`POST /api/telemetry/ingest`):**
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` (on `429` / `503`).

---

### 3. Execution Audit Logs

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/audit/logs` | Queries recent execution traces. Supports query filters: `deviceId`, `ruleId`, `triggeredOnly=true`, `since`, `limit`. |
| `GET` | `/api/audit/stats` | Returns high-resolution latency percentiles (`avgLatencyMs`, `p50Ms`, `p95Ms`, `p99Ms`, `maxMs`) and trigger tallies. |

---

### 4. Visual Rule Compiler, Live Engine & Persistence

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/rules/validate` | Pre-flight checks React Flow `{ nodes, edges }` graphs (connectivity, DAG cycles). Returns `{ valid, metadata, executionPlan }`. |
| `POST` | `/api/rules/compile` | Compiles raw visual graph into structured AST with Kahn's topological `executionPlan` (`400` on parser error). |
| `POST` | `/api/rules/deploy` | Validates, compiles, registers rule into `RuleEvaluator`, and persists to disk with SHA-256 checksum (`201 Created`). |
| `GET` | `/api/rules/active` | Lists all live deployed rules and runtime evaluation/trigger metrics. |
| `GET` | `/api/rules/:ruleId` | Fetches AST definition and live runtime metrics for a specific deployed rule. |
| `PUT` | `/api/rules/:ruleId` | Atomically hot-reloads an active rule pipeline while preserving moving-average buffers, derivative baselines, FSM states, and cooldowns (`?preserveState=false` to reset). Broadcasts `rule:reloaded`. |
| `POST` | `/api/rules/:ruleId/diff` | Pre-flight semantic AST diff inspection (`added`, `removed`, `modified`, `retained`, `topologyChanged`). |
| `DELETE` | `/api/rules/:ruleId` | Undeploys rule from `RuleEvaluator` and deletes persisted snapshot from disk. |
| `GET` | `/api/rules/export` | Exports full rule store bundle with SHA-256 checksums. |
| `POST` | `/api/rules/import` | Imports rule snapshot bundle into storage and registers valid rules into live evaluator. |
| `GET` | `/api/rules/storage/stats` | Reports persisted rule counts and storage footprint in bytes. |

---

### 5. Real-Time Socket.io Event Contract

#### Client & Device -> Server Events
- `client:join`: `{ username, role }` — Joins operator room (`operators`).
- `device:announce`: `{ deviceId, deviceType, sensorTypes, location }` — Registers hardware device in `ConnectionRegistry`.
- `device:heartbeat`: Refreshes device liveness timestamp.
- `telemetry:publish`: `{ deviceId, sensorType, value, unit }` — Streams telemetry directly over WebSockets to rule evaluator & operators.
- `rule:subscribe`: `(ruleId)` — Subscribes client to `rule:${ruleId}` and `alerts:all`.

#### Server -> Client Broadcast Events
- `client:joined`, `device:announced`, `device:connected`, `device:disconnected`, `stats:updated`, `rule:subscribed`, `telemetry:ack`
- `telemetry:stream`: Real-time incoming sensor reading broadcast to `operators`.
- `rule:triggered`: Alert payload emitted when rule conditions / composite gates / FSM nodes fire.
- `rule:reloaded`: Emitted to `operators` with semantic diff when a live rule is hot-reloaded via `PUT /api/rules/:ruleId`.
