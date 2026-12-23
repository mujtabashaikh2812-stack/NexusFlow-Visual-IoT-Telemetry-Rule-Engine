# Sprint progress: database track

One row per sprint day (Day 1 to Day 22). Where a day has a commit, the row shows
the real short hash, the commit date, and the cumulative test count at that commit.
Rows without a commit show the planned sheet date and a status.

| Day | Date | Commit | Files | Tests | Sheet requirement |
| --- | --- | --- | --- | --- | --- |
| 1 | 2026-11-19 | c084c2a | dbConnection.js, inMemoryMock.js, smokeTest.js, dbConnection.test.js, setup guide, .env.example, package.json | 22 | Resilient MongoDB connection manager with backoff, reconnect and in-memory fallback |
| 2 | 2026-11-20 | 3b2f924 | models/TelemetryPoint.js, telemetryPoint.test.js, helpers.realMongo.js | 30 | Native time-series TelemetryPoint schema |
| 3 | 2026-11-20 | 558ade7 | indexes/timeSeriesIndexes.js, timeSeriesIndexes.test.js | 39 | Compound time-series indexes |
| 4 | 2026-11-21 | a5f7526 | services/batchWriter.js, batchWriter.test.js, .env.example | 60 | Batched unordered telemetry writer |
| 5 | 2026-11-21 | f561d4c | services/retentionPolicy.js, retentionPolicy.test.js, dbConnection.js, .env.example, helpers.realMongo.js | 72 | Time-series TTL retention policy |
| 6 | 2026-11-22 | c37f961 | benchmarks/ingestionStressTest.js, ingestionStressTest.test.js, package.json | 84 | Multi-worker ingestion stress test |
| 7 | 2026-11-23 | 2ae2059 | services/writeOptimizer.js, writeOptimizer.test.js | 94 | Write concern profiles and write efficiency measurement |
| 8 | 2026-11-25 | 4071639 | benchmarks/compressionAudit.js, compressionAudit.test.js, package.json | 103 | Compression ratio analyzer |
| 9 | 2026-11-25 | 2ca3aea | models/RuleDefinition.js, ruleModel.test.js | 112 | RuleDefinition schema |
| 10 | 2026-11-25 | 8bfd8e7 | models/Device.js, deviceModel.test.js | 120 | Device registry schema |
| 11 | 2026-11-27 | b0e5219 | docs/audit/mid-project-ingestion-scorecard.json, benchmarks/ingestionAudit.js, ingestionStressTest.js, ingestionAudit.test.js, ingestionStressTest.test.js, package.json | 140 | Mid-project ingestion audit scorecard |
| 12 | 2026-11-28 | 3870bc8 | models/RuleAuditLog.js, ruleAuditLog.test.js | 148 | Rule audit log schema |
| 13 | 2026-11-29 | 66cb7ab | services/queryService.js, queryService.test.js | 164 | Dashboard query service |
| 14 | 2026-11-30 | 10f065c | aggregations/downsampling.js, services/queryService.js, downsampling.test.js | 178 | Rolling downsampling |
| 15 | 2026-12-01 | 9864c83 | aggregations/anomalyStats.js, anomalyStats.test.js | 192 | Anomaly counters |
| 16 | 2026-12-02 | 4c540eb | services/queryCache.js, queryCache.test.js | 212 | In-memory LRU query cache |
| 17 | 2026-12-10 | 69a84b7 | services/alertHistory.js, alertHistory.verify.js, alertHistory.test.js, .env.example, setup guide, package.json | 247 | Alert cooldown history store |
| 18 | 2026-12-11 | dc9564f | services/dbHealthCheck.js, dbHealthCheck.verify.js, dbHealthCheck.test.js, package.json, .env.example, setup guide, docs/SPRINT_PROGRESS.md | 272 | Database health exporter |
| 19 | 2026-12-15 | be82220 | scripts/seedFleet.js, scripts/seedRules.js, scripts/seedCommon.js, tests/seedScripts.test.js, package.json, NEXUSFLOW_DB_SETUP.md, .env.example, docs/SPRINT_PROGRESS.md | 299 | Seed scripts |
| 20 | 2026-12-18 | b951cfd | docker/mongo-replica-set.yml, docs/DATABASE_SCALING.md, tests/scalingBlueprint.test.js, docs/SPRINT_PROGRESS.md | 310 | Docker and scaling notes |
| 21 | 2026-12-21 | 9f0fec8 | tests/databaseSuite.test.js, package.json, NEXUSFLOW_DB_SETUP.md, docs/SPRINT_PROGRESS.md | 323 | Database test suite |
| 22 | 2026-12-23 | pending (this commit) | docs/DAY22_CERTIFICATION.md, tools/branchCertification.js, tests/certification.test.js, package.json, NEXUSFLOW_DB_SETUP.md, docs/SPRINT_PROGRESS.md | 335 | Final integration |

## Commits that are not sprint days

These commits are on the branch but do not match a sprint day on the sheet.
They are listed here so the table stays a true record of the branch.

| Commit | Date | Subject area | Tests after commit |
| --- | --- | --- | --- |
| ed569b7 | 2026-11-11 | Repository bootstrap: project manifest and branch topology | 0 |
| 4bf5500 | 2026-12-03 | Fix: keep readings whose insert is unconfirmed after a dropped bulk write | 213 |
| 2d1360a | 2026-12-03 | Docs: write profile, retention and benchmark variables in the env example | 213 |
| 77a1397 | 2026-12-03 | Docs: run and test commands in the README | 213 |
| a951ae8 | 2026-12-07 | Fix: treat blank retention env values as not set | 214 |

Test counts are cumulative `node --test` totals measured at each commit. For commit
2d1360a, one snapshot run reported 212 of 213 passing; a re-run of the same snapshot
reported 213 of 213, so the table shows 213.
