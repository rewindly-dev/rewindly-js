# Changelog

## 0.1.0 - 2026-12-27

The first release of `rewindly` (0.1.0) provides a JavaScript and TypeScript
client for Node.js. It includes ES modules, CommonJS and type declarations
for both formats.

### Added

- Bundle [rewindly-core 0.1.1](https://github.com/rewindly-dev/rewindly-core/releases/tag/v0.1.1)
  with daemon engine detection and Linux support from glibc 2.17.
- Create MySQL and PostgreSQL sessions with connection options for existing
  drivers and pools. Start a local `Daemon` or use an external control plane.
- Wrap individual tests with `withRewindly`, register suite hooks with
  `registerRewindly` in Jest, `node:test` and Vitest, or use `vitestFixture` for
  Vitest. Client factories support Prisma, Drizzle and Sequelize.
- Configure table exclusions and seed-key caching. Use a
  [suite baseline](docs/restoration.md#restoring-mutable-sql-rows) to restore updated
  or deleted seed rows, or handle restoration in a callback.
- Assign databases and proxy ports to process workers. Use `startWorkers`
  to provision and initialize databases and remove those created by the run.
- Use `SQLiteSession` with disconnect and reconnect hooks. If the daemon
  succeeds but reconnection fails, call `retryReconnect()` to reopen the
  database without repeating the snapshot operation.

### Known limitations

- Install the application driver and any ORM separately. SQL baseline
  restoration needs a dedicated connection to the same proxy.
- Concurrent workers need separate databases. Setting `workerId` alone
  changes the proxy port and leaves the database name unchanged.
- [SQLite snapshots](docs/usage.md#sqlite-snapshots) require an existing file
  per worker. Close all handles before capture or restore. SQLite sessions
  cannot exclude individual tables.
