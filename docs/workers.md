# Process workers and daemon ownership

## Automatic assignment and provisioning

`workerConfig(config, size?)` appends a zero-based suffix to the database
prefix and sets the port offset. Explicit `config.workerId` wins, followed by
`REWINDLY_WORKER_ID` (zero-based), Vitest's `VITEST_POOL_ID`, Jest's
`JEST_WORKER_ID` and Node cluster worker IDs. The latter three are one-based.
Serial runs default to zero.
Set the explicit override for custom runners. Supplying a size rejects
out-of-range IDs instead of sharing a database. Use separate prefixes and
port ranges for simultaneous runner invocations.

To manage fresh databases in a parent process, pass a connected admin
client for the same disposable server. Keep the admin connection in the
parent. The application user needs access to the new databases.

```typescript
import { startWorkers } from "rewindly";

const workers = await startWorkers({
  size: 4,
  session: { dbType: "postgres", database: "app_test", user: "test_user" },
  daemon: { logLevel: "warn" },
  admin,
  initialize: async (slot) => {
    await migrateAndSeed(slot.database);
  },
});
try {
  // Pass workers.session and workers.size to the runner using its setup API.
  // Each worker uses workerConfig(session, size) in registerRewindly.
  await runTests(workers.session, workers.size);
} finally {
  await workers.stop();
}
```

`initialize` is an optional application callback, called once per slot.
Omit `admin` to use existing databases. With `admin`, creation fails on
existing names, and shutdown drops only databases this run successfully
created. Use a unique prefix for every run. Omit `daemon` to use an external
control plane. Workers own their sessions and clients. Wait for all of them
to exit before calling `stop()`, then close your admin connection. Concurrent
calls share one shutdown. If a drop fails, retry `stop()` before closing the
admin connection. Only databases still owned by this run are retried.
Startup failure also attempts cleanup. A force-killed parent cannot run teardown.

## Manual configuration

Each process worker needs its own **database, session, and proxy port**. One
daemon can host many sessions of the same database engine. `workerId` changes
the port only; it does not create or select a separate database automatically:

```typescript
const workerId = Number(process.env.JEST_WORKER_ID ?? "1") - 1;
const session = await Session.create({
  dbType: "postgres",
  database: `rewindly_js_test_worker_${workerId}`,
  workerId,
  controlPlane: process.env.REWINDLY_CONTROL_PLANE,
});
// Proxy port = basePort + workerId; default basePort for PostgreSQL is 15432.
```

Provision these worker databases and their initial data separately. A parent
process should start and own the daemon, pass its control-plane URL to workers,
wait for every worker to close its pool and session, and then stop the daemon.
Workers that use an externally managed daemon should manage only their sessions.

```typescript
import { Daemon } from "rewindly";

const daemon = new Daemon({ dbType: "postgres", logLevel: "warn" });
await daemon.start();
try {
  await runWorkers({ REWINDLY_CONTROL_PLANE: daemon.controlPlaneUrl });
} finally {
  await daemon.stop();
}
```

`Daemon.start()` launches a child process and waits for readiness. The binary is
resolved from `binaryPath`, then `REWINDLYD_PATH`, then the bundled binary, then `rewindlyd` on PATH.
`stop()` is asynchronous: await it to finish shutdown. Creating or closing a
`Session` does not start or stop a daemon.

```typescript
interface DaemonConfig {
  binaryPath?: string; // Default: REWINDLYD_PATH, bundled binary, then PATH.
  dbType?: "mysql" | "postgres" | "sqlite"; // Default: mysql.
  httpAddr?: string; // Default: 127.0.0.1:13000; an unused host:port.
  logLevel?: string; // Default: info.
  stopTimeout?: number; // Shutdown timeout before SIGKILL; default: 5000.
  waitTimeout?: number; // Readiness timeout in ms; default: 10000.
}
```

An occupied HTTP address causes `start()` to reject. To use a daemon that is
already running, pass its URL to `Session.create({ controlPlane, ... })`.
The managed child's stdout and stderr are discarded, including daemon logs.
For visible logs, run `rewindlyd` separately and connect with `controlPlane`.
