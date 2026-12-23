# Day 22 production readiness certification

Project: NexusFlow Visual IoT Telemetry Rule Engine
Owner: Kuldeep Behera
Role: Time-Series and Database Engineer, persistence pod
Branch: dev-kuldeep
Head commit: 9f0fec8 (2026-12-21), the head before this certification commit
Certification date: 2026-12-23

## Summary

| Item | Value |
| --- | --- |
| Commits on this branch (through 9f0fec8) | 26 |
| Commits by Kuldeep Behera (kuldeepbehera431@gmail.com) | 25 |
| Distinct committing days | 19 |
| Tests passing | 335 |
| Tests failing | 0 |
| Tests skipped | 0 |
| Files under src/database | 19 |
| Test suite files (tests/*.test.js) | 22 |
| Dependencies | mongoose ^8.9.5 |
| Dev dependencies | mongodb-memory-server ^11.3.0 |

The commit, file and collection counts come from `npm run certify`, which reads the
repository. They are as of head 9f0fec8, the head before this certification commit.
The test figures come from the final `npm test` run on this branch: 335 tests, 335
pass, 0 fail, 0 skipped. The one commit not made by Kuldeep Behera is the repository
bootstrap, ed569b7 by 1Mujtaba1.

The certify script lives in tools/branchCertification.js, not in scripts/, because the
test that guards scripts/ (tests/seedScripts.test.js) bans Node built-ins such as fs,
path and child_process in that folder, and the script needs fs and git to read the
repository.

## What this branch delivers

One line per sprint day, with the short hash from git log:

- Day 1: c084c2a, resilient MongoDB connection manager with backoff, reconnect and in-memory fallback
- Day 2: 3b2f924, native time-series TelemetryPoint schema
- Day 3: 558ade7, compound time-series indexes on deviceId and sensorType
- Day 4: a5f7526, batched unordered telemetry writer with bounded retry queue
- Day 5: f561d4c, configurable time-series TTL retention policy
- Day 6: c37f961, multi-worker ingestion stress test for 100 virtual devices
- Day 7: 2ae2059, write concern profiles and write efficiency measurement
- Day 8: 4071639, time-series compression ratio analyzer
- Day 9: 2ca3aea, RuleDefinition schema for visual rules
- Day 10: 8bfd8e7, Device registry schema with unique deviceId index
- Day 11: b0e5219, mid-project ingestion audit scorecard
- Day 12: 3870bc8, rule audit log schema
- Day 13: 66cb7ab, dashboard query service for recent readings
- Day 14: 10f065c, rolling downsampling with 1-minute and 1-hour candles
- Day 15: 9864c83, anomaly counters for daily rule breaches
- Day 16: 4c540eb, in-memory LRU query cache with 5-second TTL
- Day 17: 69a84b7, alert cooldown history store
- Day 18: dc9564f, database health exporter
- Day 19: be82220, idempotent fleet and rule seed scripts
- Day 20: b951cfd, 3-member replica set compose file and scaling notes
- Day 21: 9f0fec8, end-to-end database suite
- Day 22: pending (this commit), this certification document, the certify script (tools/branchCertification.js) and its guard test

Non-sprint commits on the branch: ed569b7 (repository bootstrap), 4bf5500 (dropped
bulk write fix), 2d1360a (env example), 77a1397 (README run commands), a951ae8
(blank retention env fix).

## Schema inventory

| Collection | Declared in | Purpose |
| --- | --- | --- |
| devices | src/database/models/Device.js | Device registry: one document per sensor device, with a unique deviceId, sensor and status fields. |
| rule_definitions | src/database/models/RuleDefinition.js | Saved visual threshold rules (React Flow graph) with a unique ruleId. |
| rule_audit_logs | src/database/models/RuleAuditLog.js | One trigger entry each time a rule fires. |
| telemetry_points | src/database/models/TelemetryPoint.js | Native MongoDB time-series collection that holds device readings. |
| alert_history | src/database/services/alertHistory.js | Dispatched alerts, used for the cooldown window. This collection has no model file; the service declares it. |

## Index inventory

| Collection | Index name | Key | Declared in | Query it serves |
| --- | --- | --- | --- | --- |
| devices | deviceId_1 | { deviceId: 1 }, unique | src/database/models/Device.js | Find one device by its id; rejects duplicate ids. |
| rule_definitions | ruleId_1 | { ruleId: 1 }, unique | src/database/models/RuleDefinition.js | Load one rule by its id; rejects duplicate ids. |
| telemetry_points | metadata.deviceId_1_timestamp_-1 | { metadata.deviceId: 1, timestamp: -1 } | src/database/indexes/timeSeriesIndexes.js | Recent readings for one device, newest first. |
| telemetry_points | metadata.sensorType_1_timestamp_-1 | { metadata.sensorType: 1, timestamp: -1 } | src/database/indexes/timeSeriesIndexes.js | Recent readings for one sensor type, newest first. |
| alert_history | alert_history_cooldown_lookup | { ruleId: 1, deviceId: 1, channel: 1, dispatchedAt: -1 } | src/database/services/alertHistory.js | Newest dispatch for one rule, device and channel, used by the cooldown check. |

rule_audit_logs declares no index. The retention expiry on telemetry_points is a
collection option, not an index. The time-series layout of telemetry_points is set
by MongoDB when the collection is created.

## Retention and write configuration

- Default retention: 2592000 seconds (30 days). Defined in src/database/services/retentionPolicy.js as DEFAULT_RETENTION_SECONDS. It is applied as the expireAfterSeconds option of the telemetry_points collection, not as a TTL index.
- Retention overrides, in this order: the expireAfterSeconds or retentionDays option, then the TELEMETRY_RETENTION_SECONDS variable, then TELEMETRY_RETENTION_DAYS, then the 30 day default. The value off disables expiry. Defined in src/database/services/retentionPolicy.js.
- Write profiles, defined in src/database/services/writeOptimizer.js:
  - buffered (default): { w: 1, j: false }. The primary acknowledges as soon as it has the write.
  - durable: { w: 'majority', j: true }. Waits for a majority of the replica set and the journal.
  - Selected by the TELEMETRY_WRITE_PROFILE variable or the profile option. An explicit writeConcern option wins over both.
- Alert cooldown window: ALERT_COOLDOWN_MS, default 300000 milliseconds (5 minutes). Defined in src/database/services/alertHistory.js.

## Merge readiness

The simulated merge was run on 2026-12-24 in a temporary clone outside this repository,
against origin/dev-kuldeep at 9f0fec8. The clone was deleted afterwards. The repository
itself was not merged, and no merge commit was made.

Lead direction, the merge that matters for main. The probe started from origin/main
at 2501129 and ran `git merge --no-commit --no-ff origin/dev-kuldeep`. Printed output:

    Auto-merging README.md
    CONFLICT (content): Merge conflict in README.md
    Automatic merge failed; fix conflicts and then commit the result.

Exit status 1. The merge stopped with one content conflict in README.md. There are no
conflicts in schema, model, index or src/database files. The merge would add 55 paths
that main does not have yet:

    .env.example
    NEXUSFLOW_DB_SETUP.md
    docker/mongo-replica-set.yml
    docs/DATABASE_SCALING.md
    docs/SPRINT_PROGRESS.md
    docs/audit/mid-project-ingestion-scorecard.json
    package-lock.json
    package.json
    scripts/seedCommon.js
    scripts/seedFleet.js
    scripts/seedRules.js
    src/benchmarks/compressionAudit.js
    src/benchmarks/ingestionAudit.js
    src/benchmarks/ingestionStressTest.js
    src/database/aggregations/anomalyStats.js
    src/database/aggregations/downsampling.js
    src/database/dbConnection.js
    src/database/inMemoryMock.js
    src/database/indexes/timeSeriesIndexes.js
    src/database/models/Device.js
    src/database/models/RuleAuditLog.js
    src/database/models/RuleDefinition.js
    src/database/models/TelemetryPoint.js
    src/database/services/alertHistory.js
    src/database/services/alertHistory.verify.js
    src/database/services/batchWriter.js
    src/database/services/dbHealthCheck.js
    src/database/services/dbHealthCheck.verify.js
    src/database/services/queryCache.js
    src/database/services/queryService.js
    src/database/services/retentionPolicy.js
    src/database/services/writeOptimizer.js
    src/database/smokeTest.js
    tests/alertHistory.test.js
    tests/anomalyStats.test.js
    tests/batchWriter.test.js
    tests/compressionAudit.test.js
    tests/databaseSuite.test.js
    tests/dbConnection.test.js
    tests/dbHealthCheck.test.js
    tests/deviceModel.test.js
    tests/downsampling.test.js
    tests/helpers.realMongo.js
    tests/ingestionAudit.test.js
    tests/ingestionStressTest.test.js
    tests/queryCache.test.js
    tests/queryService.test.js
    tests/retentionPolicy.test.js
    tests/ruleAuditLog.test.js
    tests/ruleModel.test.js
    tests/scalingBlueprint.test.js
    tests/seedScripts.test.js
    tests/telemetryPoint.test.js
    tests/timeSeriesIndexes.test.js
    tests/writeOptimizer.test.js

Those paths are the 55 added files; main has no src directory and no package.json
today. The merge also reports the README.md conflict, so this branch does not merge
into main with zero conflicts. The README.md conflict must be resolved by the lead
during the real merge. This branch does not change README.md. Once this certification
commit is pushed, origin/dev-kuldeep also adds docs/DAY22_CERTIFICATION.md,
tools/branchCertification.js and tests/certification.test.js, so the merge would add
three paths more than the 55 listed above.

Spec direction, origin/main into dev-kuldeep, for reference. The same probe run on
dev-kuldeep reported the same single content conflict in README.md, with no conflicts
in schema or src/database files, and 46 added paths.

Both probes were stopped with `git merge --abort`, which exited 0 and left a clean tree.

## Merge runbook for the lead

The merge has not been performed. Kuldeep Behera does not merge into main.
The lead runs these commands:

    git checkout main
    git pull origin main
    git merge --no-ff origin/dev-kuldeep -m "merge: integrate persistence pod into main for v1.0.0"

If the merge reports the README.md conflict shown above, resolve README.md by hand
(keep the main text the team has agreed on), then run:

    git add README.md
    git commit -m "merge: integrate persistence pod into main for v1.0.0"

Then verify:

    npm ci
    npm test

If something fails before the merge commit exists, stop the merge with:

    git merge --abort

After the merge commit exists, git merge --abort no longer applies. Undoing the
merge on main is the lead's decision.

## Known limitations and unverified items

- Every performance number in this branch came from a temporary in-memory mongod on a developer laptop. None came from a production cluster, so no throughput, latency or compression figure here describes a production cluster.
- The in-memory fallback is a development and CI aid. It loses data when the process exits.
- main has no src directory and no package.json today, so the merge brings these files in as new additions (see the 55 paths above).
- The merge has not been performed. It is pending the lead, and the README.md conflict shown above must be resolved during it.
- README.md is in conflict in the simulated merge. This certification does not claim zero conflicts.
- rule_audit_logs declares no index, so no index on it is covered by this certification.
- alert_history has no model file. Its index is declared in src/database/services/alertHistory.js.
- An earlier npm ci on this branch reported 4 critical severity vulnerabilities. This certification run did not re-check them. They were not fixed, because dependency changes are not allowed on this branch.
- An earlier npm ci printed a warning that the mongodb-memory-server install script is not approved. This was not investigated and was not re-checked in this run.
- The final full test run on this branch skipped 0 tests (335 pass, 0 fail). Its real mongod tests in the database suite passed in that run.

## Sign-off

Certified by Kuldeep Behera, branch dev-kuldeep, 2026-12-23.
