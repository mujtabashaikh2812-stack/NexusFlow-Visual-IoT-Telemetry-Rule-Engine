# NexusFlow - Database Setup (Day 1)

## What Day 1 delivers

A connection layer for MongoDB that does not crash when the database is missing or goes away:

- **Resilient connection manager** - `DatabaseConnection` connects to MongoDB with retries.
- **Exponential backoff** - the wait between attempts doubles each time, up to a cap.
- **Auto-reconnect** - if a live connection drops, the manager recovers by itself.
- **Zero-crash fallback** - if MongoDB cannot be reached, an in-memory store with the same calls takes over, so tests and CI run anywhere. The manager never calls `process.exit`.

## Files

| File | Purpose |
| --- | --- |
| `src/database/dbConnection.js` | Connection manager, backoff function, singleton `getDatabase()` |
| `src/database/inMemoryMock.js` | Dependency-free `InMemoryStore` that answers the same calls as a MongoDB collection |
| `src/database/smokeTest.js` | Manual proof against whatever database is available |
| `tests/dbConnection.test.js` | Automated tests (`node:test`) |
| `.env.example` | Environment variable template |
| `package.json` | Scripts and the two dependencies (`mongoose`, dev: `mongodb-memory-server`) |

## Modes

`getStats().mode` is one of:

- `mongodb` - connected, `collection(name)` returns the native driver collection.
- `reconnecting` - the connection dropped; recovery is in progress; `collection(name)` returns the in-memory handle so callers do not throw.
- `memory` - MongoDB was never reachable (or recovery gave up) and the fallback is allowed; `collection(name)` returns the in-memory handle.
- `disconnected` - not connected, closed, or gave up with fallback disabled; `collection(name)` throws a clear error.

## Backoff sequence

Delay = `baseDelayMs * 2^attempt`, capped at `maxDelayMs`.

Initial connect (defaults: base 100 ms, cap 2000 ms, 3 retries = 4 attempts):

| After failed attempt | 1 | 2 | 3 | 4 |
| --- | --- | --- | --- | --- |
| Wait before next | 100 ms | 200 ms | 400 ms | none, fallback |

Longer sequence for the same function: 100, 200, 400, 800, 1600, then 2000 (capped) from attempt 5 on.

Reconnect (defaults: base 100 ms, cap 5000 ms, 10 attempts): 100, 200, 400, 800, 1600, 3200, 5000, 5000, 5000, 5000 ms.

## Reconnect behaviour and its limits

1. The manager listens to the connection's `disconnected` and `error` events. On a drop it switches to `reconnecting` and schedules an attempt after the backoff delay.
2. Only one retry timer is ever pending, so a burst of drop events does not multiply retries.
3. Each attempt goes through the same connect function as the first connection. On success the mode returns to `mongodb`, `reconnects` goes up by one and one log line is written.
4. If every attempt fails and the fallback is allowed, the mode settles into `memory` with a log line. If the fallback is disabled, the last error is kept in `getStats().lastError`, retrying stops and the mode becomes `disconnected`.
5. `close()` cancels any pending retry.

Limits to be aware of:

- Data written to the in-memory handle while `reconnecting` or `memory` is **not** copied into MongoDB afterwards. It stays in the in-memory store and is lost when the process exits.
- Handles obtained from `collection()` before a drop (native collections) are not swapped automatically; call `collection(name)` again when you need a fresh one.
- Reconnect starts only after a connection was established at least once. A server that was never reachable ends in `memory` after the initial retries.
- An initial attempt can take up to `serverSelectionTimeoutMS` (5000 ms) when the server host does not answer at all, so a fully unreachable host takes longer than the delays above.
- Unique-index options are recorded by the in-memory store but not enforced (only `_id` is unique).

## How to run

```
npm install
npm test            # all tests
npm run test:db     # just the connection and in-memory tests
npm run smoke:db    # manual proof, prints "result : PASS"
```

Unreachable database (shows the retry lines and the clean fallback):

```
MONGODB_URI=mongodb://127.0.0.1:27099/nexusflow npm run smoke:db
```

One test starts a real `mongod` through `mongodb-memory-server` (the binary is downloaded on first use). If the binary cannot be downloaded or started, that single test is skipped with a visible message and the rest still run.

## Environment variables

Explicit options passed in code win over environment variables, which win over defaults.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MONGODB_URI` | `mongodb://127.0.0.1:27017/nexusflow` | Connection string |
| `NODE_ENV` | - | `production` makes `isProductionUri()` return true |
| `DB_MAX_RETRIES` | `3` | Retries after the first failed attempt |
| `DB_BASE_DELAY_MS` | `100` | First backoff delay for the initial connect |
| `DB_MAX_DELAY_MS` | `2000` | Backoff cap for the initial connect |
| `DB_RECONNECT_MAX_ATTEMPTS` | `10` | Reconnect attempts before giving up |

The code reads the real process environment (there is no dotenv dependency); to use a `.env` file run Node with `--env-file=.env` or export the variables in your shell. `.env` is never committed. Connection strings and passwords are never printed: `getStats()` and the log lines only show host, database name and a masked error message.

## Honest note

The in-memory store keeps everything in process memory and loses all data when the process exits. It is a development and CI aid so code can run without a database installed. It is not a database and must not be relied on to keep telemetry.

## Alert cooldown history

File: `src/database/services/alertHistory.js`. It remembers every alert that was sent for one rule, device and channel, so the same alert does not go out on every reading while a value stays over its limit. It records and gates dispatches only; it never sends an SMS, webhook or email itself.

Collection: `alert_history`. Each record has `ruleId`, `deviceId`, `channel` (`sms`, `webhook` or `email`), `triggerValue`, `threshold`, `dispatchedAt` and `cooldownMs`. Lookups use one index, `alert_history_cooldown_lookup` on `ruleId`, `deviceId`, `channel` and `dispatchedAt` (newest first), created the first time the store touches the collection.

Window: the default is 300000 ms (5 minutes). `ALERT_COOLDOWN_MS` changes it for every store; a `cooldownMs` option changes it for one store; a `cooldownMs` field on one call changes it for that call only. A dispatch exactly one window old is allowed again. A blank `ALERT_COOLDOWN_MS` counts as not set; a bad value stops the store from being built with a clear error.

How the dispatcher uses it:

- `shouldDispatch(payload)`: asks before sending. Returns `allowed: true` or `allowed: false` with `remainingMs`. It writes nothing.
- `recordDispatch(payload)`: writes the record after a successful send. Returns 201, or 409 when the same alert is still inside its window (it is not written again).
- `isCoolingDown({ ruleId, deviceId, channel, now? })`: a read-only check.
- `clearHistory(filter)`: removes matching records. An empty filter is refused (400), so the whole history cannot be wiped by accident.

Status codes: 200 ok, 201 recorded, 400 invalid input (the message names the field), 409 still cooling down, 503 the database could not be reached. A 503 never throws and never logs a connection string.

Limits: the check and the write are two steps, so two processes sending the same alert at the same moment could both get through. The store is built for one process. If several workers send alerts, they need a shared lock around the check and the write before this is safe for them.

Manual check (uses a temporary collection and drops it afterwards; the real `alert_history` is not touched):

```
npm run verify:alerts
```

It prints the connection mode (`mongodb` or `memory`), each step, and `RESULT: all checks passed` or `RESULT: some checks failed`. If no database is reachable it falls back to the in-memory store after about 2 seconds.

## Database health exporter

File: `src/database/services/dbHealthCheck.js`. It builds one health report for the database: whether the connection is up, how many documents each important collection holds, and how long a small write takes. A web route can return the report as JSON. The module never binds a port and does not import a web framework: `registerHealthCheckRoute(handlers, basePath)` attaches a handler to any router that has a `get(path, handler)` method, and the caller owns the server. The default path is `/api/health/database`.

Body fields:

- `status`: `ok`, `degraded` or `down` (see below).
- `mode`: `mongodb` (real database), `memory` (in-memory fallback, also used while reconnecting) or `disconnected`.
- `connection`: `{ state, host, database }`. `state` is the raw connection state (`mongodb`, `reconnecting`, `memory` or `disconnected`). `host` never includes credentials.
- `collections`: one `{ name, count }` per collection. `count` is `null` when the read failed, never `0`.
- `collectionErrors`: `{ name, message }` for each failed read or failed write probe. Messages are redacted.
- `writeLatency`: `{ samples, minMs, avgMs, p95Ms, maxMs }` in milliseconds, or `null` when no probe ran.
- `checkedAt`: the time of the check (ISO text). `uptimeSeconds`: seconds since the current connection was made, or `null`. `version`: the body shape version (1).

Statuses:

- `down`: the database is disconnected, or every collection read failed.
- `degraded`: the average write is above 50 ms, or any collection read or write probe failed. The service is still usable.
- `ok`: everything else.

HTTP-like codes: 200 for `ok` and `degraded`, 503 for `down`. The check never throws. If something unexpected fails inside the check, the result is 503 with `{ "status": "down", "error": "<redacted>" }`. No connection string ever reaches the body.

Write probe: the check inserts a few small documents into its own collection, `db_health_probe`, times each insert, and then deletes exactly the documents it wrote. The number of probes is 5 by default and is set by `DB_HEALTH_WRITE_SAMPLES` (0 turns the probe off, the maximum is 100). Probe writes do not touch the real collections.

Manual check (uses temporary collections and drops them afterwards):

```
npm run verify:health
```

It prints PASS or FAIL for each check, the full health body as JSON, the number of checks run, and `RESULT: all checks passed` or `RESULT: some checks failed`. With no MongoDB reachable it uses the in-memory fallback, so it also runs on a laptop with no database.

## Seed scripts (demo fleet and preset rules)

Two scripts fill the database with the demo fleet and the five preset rules. They are safe to run again and again.

- `npm run seed:fleet` adds the 20 demo devices (TURBINE-01 to TURBINE-05, BOILER-01 to BOILER-04, VIBRATION-01 to VIBRATION-04, ENV-01 to ENV-04, PUMP-01 to PUMP-03). Statuses: 14 online, 3 offline, 2 maintenance, 1 retired.
- `npm run seed:rules` adds the five preset rules: high-temp-alarm (temperature above 80 C), vibration-critical (vibration above 10 mm/s), pressure-drop-warning (pressure below 4 bar), humidity-high (humidity above 70 %) and flow-stall (flow below 5 L/min). They are switched off.

Options (added after `--`, for example `npm run seed:fleet -- --dry-run`):

- `--dry-run`: shows the plan and writes nothing. It does not connect to a database.
- `--prune` (fleet only): also removes old demo devices whose ids look like the seeded ones and are no longer in the list. Other devices are never removed. Cannot be combined with `--dry-run`.
- `--activate` (rules only): also switches the five presets on.
- `--json`: prints the counts as one JSON line. `--help`: prints the usage line.
- `--target=<database name>` and `--allow-remote`: needed only for a database that is not on this machine. `--allow-remote` also needs `SEED_CONFIRM=yes` in the environment. Passwords are never printed.

What a re-run does: a device or rule that already exists is set back to the list. A device's last reading time (`lastSeenAt`) is never written, so it is kept. A rule's version and its on or off switch are kept unless `--activate` is used. No telemetry readings are written, and nothing is deleted except with `--prune`.

Exit codes: 0 when the run worked or was a dry run, 2 for bad options or a refused target, 1 when the database cannot be reached or a write fails.

Checks: `npm run seed:fleet -- --dry-run` and `npm run seed:rules -- --dry-run` need no database. The real-database test in `tests/seedScripts.test.js` starts a temporary MongoDB and skips with a visible message if it cannot start.

## End-to-end database suite

`tests/databaseSuite.test.js` is one file that walks the whole database path in five phases, in order. Run it with:

```
npm run test:suite
```

- Phase A (real MongoDB): creates `telemetry_points` as a time-series collection (time field `timestamp`, meta field `metadata`, granularity seconds), builds the two required compound indexes, and checks them. It also reports the server version.
- Phase B (real MongoDB): writes 1000 readings from 20 devices through the batch writer. Checks that every batch is no larger than the batch size and that no reading is lost. An invalid reading is refused before it is written. A row the server rejects is reported by its position, and the good rows in the same batch are still stored.
- Phase C (retention): applies a 1-second window, verifies it, and reads it back. Then it checks that the server removes an old reading on its own while a reading stamped later than now is kept. The real expiry check waits up to 60 seconds. On a slow machine it may skip with a visible message; the policy checks above it still run. The in-memory pruner is tested with a fixed clock, so it is always deterministic.
- Phase D (rule audit log): stores five audit entries over three rules and two devices, then checks newest-first order, filters by rule and device, counts, an unknown rule (empty list), a full round trip of one entry, and the 64-character limit on action names.
- Phase E (no database needed): repeats the batch and audit checks on the in-memory store, and checks that the health report says `ok` in memory mode.

The real MongoDB tests use a temporary server (the same one as the other database tests). If it cannot start, those tests skip with the reason shown. Phase E always runs, so the suite still proves something on a machine with no database.

## Branch certification (Day 22)

The production readiness certification for this branch is in `docs/DAY22_CERTIFICATION.md`. It lists the collections, indexes, retention and write settings, and the merge runbook for the lead.

To print the facts the document is built from, run:

```
npm run certify
```

The script is `tools/branchCertification.js`. It only reads the repository (git history, package.json, the model and index files, and `.env.example`). It makes no network or database calls and never reads `.env`. To include the test totals, save a full `npm test` output to a file outside the repository and pass it in:

```
npm run certify -- --test-log=/path/to/saved-test-output.txt
```
