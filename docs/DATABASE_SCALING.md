# Database scaling and high availability (Day 20 blueprint)

This note explains how the NexusFlow telemetry database grows from one MongoDB server to a replica set (for failover) and then to a sharded cluster (for more write load and storage). The local replica set is in `docker/mongo-replica-set.yml`. Nothing in this note has been run against a production database.

## Stage 1: single server (today)

The app connects to one `mongod` with the connection manager in `src/database/dbConnection.js`. If MongoDB is not reachable, the in-memory fallback takes over, so tests run anywhere. This stage has no failover: if the server stops, writes stop too.

## Stage 2: replica set (failover)

A replica set is one primary and two or more secondaries that hold the same data. If the primary fails, the others elect a new primary. Use an odd number of voting members (3 is the usual choice) so that a majority can always be found when one member is lost.

### Local replica set with Docker

1. Start the three members:

   ```
   docker compose -f docker/mongo-replica-set.yml up -d
   ```

2. Initiate the set once (run it inside the first container; the member names are the Docker service names):

   ```
   docker exec -it nexusflow-mongo1 mongosh --quiet --eval "rs.initiate({_id: 'rs0', members: [{_id: 0, host: 'mongo1:27017'}, {_id: 1, host: 'mongo2:27018'}, {_id: 2, host: 'mongo3:27019'}]})"
   ```

   Then check that one member is `PRIMARY` and two are `SECONDARY`:

   ```
   docker exec -it nexusflow-mongo1 mongosh --quiet --eval "rs.status().members.map(m => m.name + ' ' + m.stateStr)"
   ```

3. Let the host machine reach the member names. Add this line to the hosts file on the computer that runs the app (`/etc/hosts` on Linux and macOS, `C:\Windows\System32\drivers\etc\hosts` on Windows):

   ```
   127.0.0.1 mongo1 mongo2 mongo3
   ```

4. Point the app at the set. Put this in `.env` (no username or password is needed for this local set):

   ```
   MONGODB_URI=mongodb://mongo1:27017,mongo2:27018,mongo3:27019/nexusflow?replicaSet=rs0
   ```

   Keep `.env` out of git. Do not put credentials in this file for the local set.

### Write safety

The write profiles in `src/database/services/writeOptimizer.js` set how many members must confirm a write:

- `buffered` (default): `{ w: 1, j: false }`. Fastest. A primary failure right after a write can lose that write.
- `durable`: `{ w: 'majority', j: true }`. Waits until a majority of members has the write. Use this where losing a record matters more than speed (for example rule audit records), and measure the extra delay before choosing it for the telemetry stream.

Choose the profile with `TELEMETRY_WRITE_PROFILE`. The profile only changes the write confirmation; it does not change the schema.

### What this stage does not cover

- No authentication, no TLS, no keyfile. Add these before any shared or production use.
- No backups. Use MongoDB backup tools or the cloud provider's snapshots.
- Failover has not been tested in this repository, because Docker is not available in the sprint environment. Test it on your own machine before relying on it.

## Stage 3: sharded cluster (more load and storage)

Sharding splits a collection across several replica sets (shards). Use it when one set can no longer keep up with the write rate or the storage size. A sharded cluster needs config servers and `mongos` routers, so it is a larger job than stage 2 and is documented here as a plan only.

### Time-series collections and the shard key

The telemetry data lives in a native time-series collection (`timeField: 'timestamp'`, `metaField: 'metadata'`). When it is sharded:

- Shard on a field inside the `metaField`, for example `{ 'metadata.deviceId': 1 }` or a hashed key on `metadata.deviceId`. MongoDB's guidance is to use the metaField because it has enough distinct values to spread the data across shards.
- Newer MongoDB versions discourage a shard key that uses the `timeField`. Check the sharding documentation for the exact server version before choosing the key.
- Sharding needs an index that supports the shard key. For a collection that already exists, create it first, for example `db.<collection>.createIndex({ 'metadata.deviceId': 'hashed' })`.
- A new collection is sharded with the `timeseries` option, for example `sh.shardCollection('nexusflow.telemetry', { 'metadata.deviceId': 1 }, { timeseries: { timeField: 'timestamp', metaField: 'metadata', granularity: 'seconds' } })`. An existing time-series collection is sharded without that option.
- Zone sharding is not supported for time-series collections, and the balancer spreads their data evenly across the shards.
- Resharding a time-series collection depends on the server version. Check the limits page for your version before planning a change of shard key.

Shard-key choice is hard to undo, so decide it with the data volumes in mind (20 demo devices today, 100 devices in the benchmark).

Sources:

- [Shard a time series collection (MongoDB 7.0 manual)](https://www.mongodb.com/docs/v7.0/core/timeseries/timeseries-shard-collection/)
- [Shard a time series collection (MongoDB 8.0 manual)](https://www.mongodb.com/docs/v8.0/core/timeseries/timeseries-shard-collection/)
- [Time series collection considerations (MongoDB 8.2 manual)](https://www.mongodb.com/docs/v8.2/core/timeseries/timeseries-considerations/)

## Summary

| Stage | What it gives | Status in this repo |
| --- | --- | --- |
| 1. Single server | Simple dev setup, in-memory fallback | In place |
| 2. Replica set | Automatic failover, durable write profile | Compose file and steps written; not run here |
| 3. Sharded cluster | More write throughput and storage | Plan only |
