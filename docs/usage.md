# Using rewindly

## Installation and module formats

```bash
npm install --save-dev rewindly
# or: pnpm add --save-dev rewindly
```

The package provides CommonJS, ES modules, and declarations for both TypeScript
module formats:

```javascript
// CommonJS (.cjs)
const { Session, Daemon, DBType, withRewindly } = require("rewindly");
```

```javascript
// ES module (.mjs, or .js in a package with "type": "module")
import { Session, Daemon, DBType, withRewindly } from "rewindly";
```

```typescript
import { Session, type SessionConfig, type EndTestResult } from "rewindly";
```

The package keeps its daemon private to the client. To run the shell
examples below with the bundled executable, define this function in the
project directory or use [Daemon](workers.md) from JavaScript.

```bash
rewindlyd() {
  command "$(node -p 'require("rewindly").binaryPath()')" "$@"
}
```

## MySQL quick start

Install the driver and start the daemon in a separate terminal.

```bash
npm install --save-dev mysql2
rewindlyd --db-type mysql --http-addr 127.0.0.1:13000
```

```typescript
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { Session, withRewindly } from "rewindly";

const session = await Session.create({
  dbType: "mysql",
  database: "rewindly_js_test_main",
  user: "test_user",
  password: "test_password",
});

let pool: mysql.Pool | undefined;
try {
  pool = mysql.createPool({
    ...session.connectionOptions(),
    connectionLimit: 4,
  });
  const db = pool;
  await db.query("CREATE TABLE IF NOT EXISTS events (id INT PRIMARY KEY, name VARCHAR(255))");
  // Load seeds or initial fixtures through the proxy before setup.
  await session.setup();

  await withRewindly(session, "creates an event", async () => {
    await db.query("INSERT INTO events (id, name) VALUES (?, ?)", [1, "example"]);
    const [rows] = await db.query<mysql.RowDataPacket[]>("SELECT * FROM events");
    assert.equal(rows.length, 1);
  })();
  // Test-created rows have now been removed by the daemon.
} finally {
  try {
    await pool?.end();
  } finally {
    await session.close();
  }
}
```

If `mysql2` reports `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`, pass the MySQL
server's trusted PEM public key as `serverPublicKey` in the pool options
alongside `session.connectionOptions()`. Obtain the key directly from the
test server or its administrator.

Several connections can participate in one test. There is no single-connection
requirement. Direct queries, prepared statements, and application transactions
use the driver's normal behavior. Await all database work and finish open
transactions before ending the test.

## PostgreSQL

Start a PostgreSQL daemon (`rewindlyd --db-type postgres`) and use a `pg` pool:

```bash
npm install --save-dev pg
# TypeScript projects also need the driver's declarations:
npm install --save-dev @types/pg
```

```typescript
import pg from "pg";
import { Session } from "rewindly";

const session = await Session.create({
  dbType: "postgres",
  database: "rewindly_js_test_main",
  user: "test_user",
  password: "test_password",
  searchPath: "app,public",
});
const pool = new pg.Pool({ ...session.connectionOptions(), max: 4 });
// Apply migrations and load initial data through pool.
await pool.query("SELECT 1"); // Establish a proxy connection.
await session.setup();
// Bracket each test as shown below, then close pool and session in finally.
```

`searchPath` is sent to the daemon for setup and cleanup. PostgreSQL
`connectionOptions()` and `dsn()` also configure the driver's search path and
disable SSL for the local proxy. If you customize the connection configuration,
retain the same search path on every application connection. For non-public
schemas, use consistent table names in queries and `exceptTables`.

`Session.create()` infers the database engine from `dbType`. Its connection
options have the appropriate driver type: `Session<"mysql">` returns
`MySQLConnectionOptions`, while `Session<"postgres">` returns
`PostgreSQLConnectionOptions`. The generic `ConnectionOptions<T>` type is also
exported. This lets `mysql2.createPool()` and `new pg.Pool()` accept the returned
options directly in strict TypeScript projects.

`dsn()` rejects database names that the recommended drivers cannot faithfully
decode from a URL, including `.` and `..`. Use `connectionOptions()` for those
names. PostgreSQL additionally rejects names containing reserved URL characters
such as `/`, `?`, or `#`; MySQL supports those encoded characters. Ordinary
Unicode names and spaces are supported.

## Lifecycle and test hooks

Use this order for each session:

1. Create the session and connect the application's driver to its proxy.
2. Apply migrations and load seeds or initial fixtures.
3. Call `setup()` after that initial data exists and before the first test.
4. Call `startTest(name)` before any per-test setup that may write to the DB.
5. Run setup callbacks, the test, and teardown callbacks inside the boundary.
6. Call `endTest()` after teardown writes finish, then restore baseline rows if needed.
7. Close application pools, close the session, and finally stop an owned daemon.

For explicit control, make the entire test boundary one `try`/`finally`:

```typescript
await session.startTest("example");
try {
  try {
    await setupForThisTest();
    await runThisTest();
  } finally {
    await teardownForThisTest();
  }
} finally {
  const result = await session.endTest();
  // result.restore_tables and result.restore_all_dependents are atomic metadata.
}
```

`withRewindly(session, name, fn, restore?)` returns an async function suitable for
Jest, Vitest, `node:test`, or direct invocation. It starts tracking, awaits `fn`,
and always attempts to end a successfully started test, including when `fn`
throws. Put database-writing setup and teardown inside `fn` with their own
`try`/`finally`. If using framework hooks, check the framework's actual ordering
so start precedes all setup writes and end follows all teardown writes. Disable
concurrent tests within a shared session and database.

The wrapper preserves a test failure when cleanup succeeds. If both the test
and cleanup or restoration fail, it throws an `AggregateError` containing both
failures.

## Jest, `node:test` and Vitest

Register one suite inside an outer `describe`. Put application hooks and tests
in a nested `describe` so per-test writes stay inside tracking even when runners
order hooks in the same scope differently. Start the daemon separately. For
this example, use one serial worker and a migrated disposable PostgreSQL DB.

```typescript
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import { registerRewindly, prisma } from "rewindly";

describe("events", () => {
  const suite = registerRewindly(
    { beforeAll, beforeEach, afterEach, afterAll },
    {
      session: {
        dbType: "postgres",
        database: "rewindly_js_test_main",
        user: "test_user",
        password: "test_password",
      },
      client: (s) => prisma(new PrismaClient({ datasourceUrl: s.dsn() })),
      testName: () => expect.getState().currentTestName,
      // Optional prepare(db) loads seeds before the baseline is captured.
      // Optional restore(result, db) restores mutable rows after cleanup.
    },
  );

  describe("writes", () => {
    beforeEach(async () => {
      await suite.db.event.create({ data: { id: 1 } });
    });
    it("sees its own event", async () => {
      expect(await suite.db.event.count()).toBe(1);
    });
    it("can reuse the same primary key", async () => {
      expect(await suite.db.event.findUnique({ where: { id: 1 } })).toBeTruthy();
    });
  });
});
```

- **Jest** can import the same hooks and assertions from `@jest/globals`.
- **Vitest** uses its default sequential tests and stacked hooks.
- **Node.js** provides hooks in `node:test`. Pass the module directly to
  `registerRewindly` to use the test context's name. An explicit `testName`
  callback takes precedence.

Avoid concurrent tests in a shared suite. For parallel files follow
[worker isolation](workers.md).

Read `suite.db` inside callbacks. The suite creates its session in `beforeAll`,
connects the client, awaits `prepare`, then calls `setup`. It starts each test
before nested setup and awaits cleanup and optional restoration after nested
teardown. A failed start, cleanup or restore blocks further tests in the suite.
The suite closes its client before deleting the proxy session, including on
setup failure. Pass a fresh client owned by this suite. Keep the daemon running
until all suites have finished. Avoid wrapping the same tests in `withRewindly`.

If a nested `afterEach` throws, the runner may skip Rewindly’s outer
`afterEach`. The next test then reports that a test is still active.
Check the first teardown failure and restart the suite with a clean database.

### Node.js test runner

Save this as `events.test.mjs` and run `node --test --test-concurrency=1 events.test.mjs`.
Use a PostgreSQL daemon, the migrated database and the Prisma client from
the example above.

```js
import assert from "node:assert/strict";
import * as runner from "node:test";
import { PrismaClient } from "@prisma/client";
import { prisma, registerRewindly } from "rewindly";

runner.describe("events", () => {
  const suite = registerRewindly(runner, {
    session: {
      dbType: "postgres",
      database: "rewindly_js_test_main",
      user: "test_user",
      password: "test_password",
    },
    client: (s) => prisma(new PrismaClient({ datasourceUrl: s.dsn() })),
  });

  runner.describe("writes", () => {
    runner.beforeEach(async () => {
      await suite.db.event.create({ data: { id: 1 } });
    });
    runner.it("sees its own event", async () => {
      assert.equal(await suite.db.event.count(), 1);
    });
  });
});
```

`registerRewindly` does not support `t.test()` inside a running test.
Each subtest inherits the parent’s `beforeEach` and tries to start a second
test on the active session. For independent cleanup, use sibling `it()`
cases inside a `describe()` as above. To share one cleanup boundary, use
`withRewindly` directly on a manually managed session and await each subtest
inside the wrapped callback.

Use Node.js 20.13.0 or later on the 20.x line, or Node.js 22+. Earlier
20.x releases run the outer `afterEach` before nested teardown, leaving
teardown writes outside the cleanup boundary.

### ORM connections

Choose one client factory. Install only the ORM and driver you use. The
example above uses Prisma 6 with a generated Event model. The adapter calls
`$connect()` and `$disconnect()`. For clients built with a driver adapter,
configure that driver with the session's proxy options.

For Drizzle, pass a database backed by a promise-based pool. Rewindly runs
`SELECT 1` on `$client` before setup and calls `end()` at shutdown.

```typescript
import { drizzle as manageDrizzle } from "rewindly";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

// In registerRewindly options for PostgreSQL
client: s => manageDrizzle(drizzle(new Pool(s.connectionOptions()))),
```

```typescript
import { drizzle as manageDrizzle } from "rewindly";
import { drizzle } from "drizzle-orm/mysql2";
import { createPool } from "mysql2/promise";

// In registerRewindly options for MySQL
client: s => manageDrizzle(drizzle(createPool(s.connectionOptions()))),
```

For Sequelize 6, Rewindly calls `authenticate()` and `close()`.

```typescript
import { sequelize } from "rewindly";
import { Sequelize } from "sequelize";

// In registerRewindly options
client: s => sequelize(new Sequelize(s.dsn(), { logging: false })),
```

These examples assume the default schema. For custom PostgreSQL schemas,
configure the ORM's schema and driver options consistently with `searchPath`.
Use the proxy for every model and pool. A client factory can also return a
custom `TestClient<C>` with `db`, async `connect()` and async `close()`.
The hooks preserve the type of `db` and leave transaction handling to the ORM.

The [acceptance suite](https://github.com/rewindly-dev/rewindly-js/blob/main/test/adapters/README.md) exercises all three
runners and ORMs separately from the ordinary driver integration tests.

## Vitest fixtures

Use `vitestFixture` with `test.extend` when tests get their resources from
fixtures. The client is prepared once in the suite. Tracking starts when
Vitest requests `db` and ends after dependent fixtures finish. Put setup
and teardown writes in those fixtures. Use `registerRewindly` instead if
ordinary `beforeEach` and `afterEach` hooks need to be covered.

```typescript
import { beforeAll, afterAll, test, expect } from "vitest";
import { vitestFixture, prisma, workerConfig } from "rewindly";
import { PrismaClient } from "@prisma/client";

const spec = test.extend<{ db: PrismaClient }>({
  db: vitestFixture(
    { beforeAll, afterAll },
    {
      session: workerConfig({
        dbType: "postgres",
        database: "app_test",
        user: "test_user",
        password: "test_password",
      }),
      client: (s) => prisma(new PrismaClient({ datasourceUrl: s.dsn() })),
    },
  ),
});

spec("starts empty", async ({ db }) => {
  expect(await db.event.count()).toBe(0);
});
```

This example uses migrated worker databases named `app_test_0`, `app_test_1`,
etc. Keep tests sharing a fixture sequential.

## SQLite snapshots

Start `rewindlyd --db-type sqlite` or use `new Daemon({ dbType: "sqlite" })`.
Each worker needs a separate absolute file path and session ID. The following
example uses a synchronous SQLite handle and a disposable directory shared
with the daemon. The directory must already exist.

```typescript
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { beforeAll, afterAll, test, expect } from "vitest";
import { detectWorkerId, sqlite, vitestFixture } from "rewindly";

const workerId = detectWorkerId();
const spec = test.extend<{ db: DatabaseSync }>({
  db: vitestFixture(
    { beforeAll, afterAll },
    {
      sqlite: { database: join(process.cwd(), `test-${workerId}.sqlite`), workerId },
      client: (filename) => sqlite(new DatabaseSync(filename)),
      prepare(db) {
        db.exec("CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY)");
      },
    },
  ),
});

spec("insert", ({ db }) => {
  db.exec("INSERT INTO events VALUES (1)");
  expect(db.prepare("SELECT id FROM events").get()?.id).toBe(1);
});
```

The same `sqlite` and `client` options work with `registerRewindly`. The
factory creates the file before registration and opens a fresh handle after
each successful snapshot or restore. Apply connection settings such as PRAGMAs
in the factory. Always read the current handle from the fixture or suite.
With older Vite versions use `createRequire(import.meta.url)("node:sqlite")`
from `node:module` to load the built-in driver. On older Node releases use
a compatible third-party file driver.

For existing pools use `SQLiteSession.create({ database, disconnect, reconnect })`
with an existing file. Both hooks are mandatory and may be async. Finish all
work and close every connection in `disconnect`. The session calls it before
`setup()`, `endTest()` and `close()`. Failed daemon operations leave handles
closed for retry. A `ReconnectError` means the daemon operation succeeded.
Fix the hook and call `retryReconnect()` only. Use `withRewindly` or explicit
start/end calls as usual. The default session ID is 16300 + workerId.
SQLite restores the whole file, including schema and sequences. Memory
databases, URI filenames, table exclusions and proxy credentials are unsupported.
