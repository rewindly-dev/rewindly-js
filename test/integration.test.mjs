import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import pg from "pg";
import mysql from "mysql2/promise";
import { Daemon, DBType, Session, withRewindly } from "../dist/index.mjs";
import { mysqlOptions } from "./mysql-options.mjs";

// Opt-in only. The caller creates two disposable, initially empty databases.
// This script never creates/drops databases or modifies another database.
const ordinary = "rewindly_js_ordinary";
const baseline = "rewindly_js_baseline";
const excluded = "rewindly_js_excluded";
const schema = "rewindly_js_scope";
const fixtures = [
  { id: 1, name: "first" },
  { id: 2, name: "second" },
];

function parseDsn(value, dbType) {
  const url = new URL(value);
  const expected = dbType === DBType.PostgreSQL ? ["postgres:", "postgresql:"] : ["mysql:"];
  assert.ok(expected.includes(url.protocol), "DSN must match the tested database engine");
  const database = decodeURIComponent(url.pathname.slice(1));
  assert.match(
    database,
    /^rewindly_js_test_[a-z0-9_]+$/,
    "Integration databases must have a rewindly_js_test_ prefix and contain only lowercase letters, digits and underscores",
  );
  assert.equal(url.search, "", "Supply a plain test DSN without driver query parameters");
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port || (dbType === DBType.PostgreSQL ? 5432 : 3306)),
    database,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
}

async function freePort(port = 0) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const selected = server.address().port;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return selected;
}

async function workerBasePort() {
  // Reserve-check adjacent ports because Session maps workerId to basePort + id.
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = await freePort();
    if (port === 65535) {
      continue;
    }
    try {
      await freePort(port + 1);
      return port;
    } catch {
      /* Try another pair. */
    }
  }
  throw new Error("Could not find two available worker proxy ports");
}

function createPool(dbType, options) {
  if (dbType === DBType.PostgreSQL) {
    const pool = new pg.Pool({ ...options, max: 4, ssl: false, connectionTimeoutMillis: 5000 });
    // Connection errors must fail a test rather than escape as an unhandled event.
    let poolError;
    pool.on("error", (error) => {
      poolError = error;
    });
    return {
      query: async (sql, values) => {
        if (poolError) {
          throw poolError;
        }
        return (await pool.query(sql, values)).rows;
      },
      connect: async () => {
        if (poolError) {
          throw poolError;
        }
        const client = await pool.connect();
        return {
          query: async (sql, values) => (await client.query(sql, values)).rows,
          prepared: async (name, sql, values) =>
            (await client.query({ name, text: sql, values })).rows,
          release: () => client.release(),
        };
      },
      end: () => pool.end(),
    };
  }
  const pool = mysql.createPool({
    ...mysqlOptions(options),
    connectionLimit: 4,
    connectTimeout: 5000,
  });
  return {
    query: async (sql, values) => {
      const [rows] = await pool.query(sql, values);
      return Array.isArray(rows) ? rows.map((row) => ({ ...row })) : rows;
    },
    connect: async () => {
      const client = await pool.getConnection();
      return {
        query: async (sql, values) => {
          const [rows] = await client.query(sql, values);
          return Array.isArray(rows) ? rows.map((row) => ({ ...row })) : rows;
        },
        prepared: async (_name, sql, values) => (await client.execute(sql, values))[0],
        release: () => client.release(),
      };
    },
    end: () => pool.end(),
  };
}

async function assertEmptyDatabase(pool, dbType) {
  const rows = await pool.query(
    dbType === DBType.PostgreSQL
      ? "SELECT tablename FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')"
      : "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()",
  );
  assert.equal(rows.length, 0, "Refusing to use a test database that already contains tables");
}

async function createWorker(dbType, options, daemon, basePort, workerId, resources) {
  const direct = createPool(dbType, options);
  resources.direct.push(direct);
  await assertEmptyDatabase(direct, dbType);
  if (dbType === DBType.PostgreSQL) {
    // CREATE fails if a previous run left this schema behind, before modifying it.
    await direct.query(`CREATE SCHEMA ${schema}`);
    resources.schemas.push(direct);
  }
  const host = options.host.includes(":") ? `[${options.host}]` : options.host;
  const session = await Session.create({
    dbType,
    controlPlane: daemon.controlPlaneUrl,
    upstream: `${host}:${options.port}`,
    database: options.database,
    user: options.user,
    password: options.password,
    basePort,
    workerId,
    exceptTables: { [baseline]: { cached: true }, [excluded]: { cached: false } },
    ...(dbType === DBType.PostgreSQL ? { searchPath: `${schema},public` } : {}),
  });
  resources.sessions.push(session);
  // Exercise both driver helper forms across workers. TLS is not supported by
  // the SQL inspection proxy; PostgreSQL options are supplied by the client.
  const pool = createPool(
    dbType,
    workerId === 0
      ? dbType === DBType.PostgreSQL
        ? { connectionString: session.dsn() }
        : { uri: session.dsn() }
      : session.connectionOptions(),
  );
  resources.pools.push(pool);
  for (const table of [ordinary, baseline, excluded]) {
    await pool.query(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, name VARCHAR(100) NOT NULL)`);
    if (dbType === DBType.MySQL) {
      resources.tables.push({ direct, table });
    }
  }
  await pool.query(`INSERT INTO ${baseline} (id, name) VALUES (1, 'first'), (2, 'second')`);
  await pool.query(`INSERT INTO ${excluded} (id, name) VALUES (1, 'kept')`);
  return { session, pool, direct };
}

async function restoreFixtures(pool, dbType, result) {
  assert.equal(result.restore_all_dependents, false);
  const identifier = dbType === DBType.PostgreSQL ? `"${baseline}"` : `\`${baseline}\``;
  assert.ok(
    result.restore_tables.includes(identifier),
    `Cached mutable baseline must be reported atomically: ${JSON.stringify(result)}`,
  );
  // This is an explicit sample data adapter, with no framework or ORM dependency.
  // It restores only the synthetic table owned by this test.
  for (const row of fixtures) {
    const sql =
      dbType === DBType.PostgreSQL
        ? `INSERT INTO ${baseline} (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`
        : `INSERT INTO ${baseline} (id, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name)`;
    await pool.query(sql, [row.id, row.name]);
  }
}

async function verifyBaseline(pool) {
  assert.deepEqual(await pool.query(`SELECT id, name FROM ${baseline} ORDER BY id`), fixtures);
  assert.deepEqual(await pool.query(`SELECT id, name FROM ${ordinary} ORDER BY id`), []);
}

async function cleanup(daemon, dbType, resources) {
  // All stages are attempted even if the test or an earlier teardown fails.
  const cleanupErrors = [];
  const attempt = async (fn) => {
    try {
      await fn();
    } catch (error) {
      cleanupErrors.push(error);
    }
  };
  for (const pool of resources.pools) {
    await attempt(() => pool.end());
  }
  for (const session of resources.sessions) {
    await attempt(() => session.close());
  }
  for (const direct of resources.schemas) {
    await attempt(() => direct.query(`DROP SCHEMA ${schema} CASCADE`));
  }
  if (dbType === DBType.MySQL) {
    for (const { direct, table } of resources.tables) {
      await attempt(() => direct.query(`DROP TABLE ${table}`));
    }
  }
  for (const pool of resources.direct) {
    await attempt(() => pool.end());
  }
  await attempt(() => daemon.stop());
  return cleanupErrors;
}

for (const [dbType, prefix] of [
  [DBType.PostgreSQL, "POSTGRES"],
  [DBType.MySQL, "MYSQL"],
]) {
  const dsn = process.env[`REWINDLY_TEST_${prefix}_DSN`];
  const workerDsn = process.env[`REWINDLY_TEST_${prefix}_WORKER_DSN`];
  test(
    `${dbType}: ordinary driver pool and client lifecycle`,
    {
      skip:
        !dsn && `Set REWINDLY_TEST_${prefix}_DSN to a dedicated empty rewindly_js_test_ database`,
      timeout: 120000,
    },
    async (t) => {
      const options = parseDsn(dsn, dbType);
      const workerOptions = workerDsn ? parseDsn(workerDsn, dbType) : undefined;
      if (workerOptions) {
        assert.notEqual(
          options.database,
          workerOptions.database,
          "Workers must use distinct database names",
        );
      }
      const controlPort = await freePort();
      const basePort = await workerBasePort();
      const daemon = new Daemon({
        dbType,
        httpAddr: `127.0.0.1:${controlPort}`,
        logLevel: "warn",
      });
      const resources = { pools: [], sessions: [], schemas: [], tables: [], direct: [] };
      try {
        await daemon.start();
        const first = await createWorker(dbType, options, daemon, basePort, 0, resources);
        await t.test("setup is required after loading fixtures", async () => {
          await assert.rejects(first.session.startTest("before setup"), /setup|precondition/i);
          await first.session.setup();
        });

        await t.test(
          "commits, rollbacks, prepared writes and two simultaneous connections",
          async () => {
            const placeholder = dbType === DBType.PostgreSQL ? "$1, $2" : "?, ?";
            let restored;
            const returned = await withRewindly(
              first.session,
              "real driver transactions",
              async () => {
                const a = await first.pool.connect();
                const b = await first.pool.connect();
                try {
                  await a.query("BEGIN");
                  await a.prepared(
                    "insert_ordinary",
                    `INSERT INTO ${ordinary} (id, name) VALUES (${placeholder})`,
                    [1, "committed"],
                  );
                  await a.query("COMMIT");
                  await a.query("BEGIN");
                  await a.prepared(
                    "insert_ordinary",
                    `INSERT INTO ${ordinary} (id, name) VALUES (${placeholder})`,
                    [2, "rolled back"],
                  );
                  await a.query("ROLLBACK");
                  await b.prepared(
                    "insert_other_connection",
                    `INSERT INTO ${ordinary} (id, name) VALUES (${placeholder})`,
                    [3, "other connection"],
                  );
                  const status = await first.session.status();
                  assert.equal(status.state, "testing");
                  assert.ok(
                    status.connected_connections >= 2,
                    "Pool connections must share one session",
                  );
                  assert.deepEqual(await b.query(`SELECT id FROM ${ordinary} ORDER BY id`), [
                    { id: 1 },
                    { id: 3 },
                  ]);
                  await a.query(`UPDATE ${baseline} SET name = 'changed' WHERE id = 1`);
                  await b.query(`DELETE FROM ${baseline} WHERE id = 2`);
                  await b.query(`INSERT INTO ${baseline} (id, name) VALUES (3, 'created')`);
                  await a.query(`INSERT INTO ${excluded} (id, name) VALUES (2, 'also kept')`);
                  return "body result";
                } finally {
                  a.release();
                  b.release();
                }
              },
              async (result) => {
                restored = result;
                await restoreFixtures(first.pool, dbType, result);
              },
            )();
            assert.equal(returned, "body result");
            assert.ok(restored);
            await verifyBaseline(first.pool);
            assert.deepEqual(await first.pool.query(`SELECT id FROM ${excluded} ORDER BY id`), [
              { id: 1 },
              { id: 2 },
            ]);
          },
        );

        await t.test("raised test body still cleans and invokes restoration", async () => {
          const failure = new Error("intentional integration failure");
          let called = false;
          await assert.rejects(
            withRewindly(
              first.session,
              "raised body",
              async () => {
                await first.pool.query(`INSERT INTO ${ordinary} (id, name) VALUES (10, 'failure')`);
                await first.pool.query(`UPDATE ${baseline} SET name = 'failure' WHERE id = 1`);
                throw failure;
              },
              async (result) => {
                called = true;
                await restoreFixtures(first.pool, dbType, result);
              },
            )(),
            (error) => error === failure,
          );
          assert.equal(called, true);
          await verifyBaseline(first.pool);
        });

        await t.test(
          "endTest forwards atomic metadata to an async restoration callback",
          async () => {
            await first.session.startTest("manual boundary");
            await first.pool.query(`DELETE FROM ${baseline} WHERE id = 2`);
            let received;
            const result = await first.session.endTest(async (metadata) => {
              received = metadata;
              await restoreFixtures(first.pool, dbType, metadata);
            });
            assert.deepEqual(result, received);
            await verifyBaseline(first.pool);
          },
        );

        await t.test(
          "worker databases and session lifecycles are independent",
          {
            skip:
              !workerOptions &&
              `Set REWINDLY_TEST_${prefix}_WORKER_DSN for a second dedicated database`,
          },
          async () => {
            const second = await createWorker(
              dbType,
              workerOptions,
              daemon,
              basePort,
              1,
              resources,
            );
            assert.equal(second.session.proxyPort, first.session.proxyPort + 1);
            await second.session.setup();
            await first.session.startTest("worker 0");
            await second.session.startTest("worker 1");
            await Promise.all([
              first.pool.query(`INSERT INTO ${ordinary} (id, name) VALUES (20, 'worker 0')`),
              second.pool.query(`INSERT INTO ${ordinary} (id, name) VALUES (30, 'worker 1')`),
            ]);
            await first.session.endTest();
            assert.deepEqual(await first.pool.query(`SELECT id FROM ${ordinary}`), []);
            assert.deepEqual(await second.pool.query(`SELECT id FROM ${ordinary}`), [{ id: 30 }]);
            await second.session.endTest();
            await verifyBaseline(first.pool);
            await verifyBaseline(second.pool);
          },
        );
      } catch (error) {
        const cleanupErrors = await cleanup(daemon, dbType, resources);
        if (cleanupErrors.length) {
          throw new AggregateError(
            [error, ...cleanupErrors],
            "Integration test and teardown failed",
            { cause: error },
          );
        }
        throw error;
      }
      const cleanupErrors = await cleanup(daemon, dbType, resources);
      if (cleanupErrors.length) {
        throw new AggregateError(cleanupErrors, "Integration teardown failed");
      }
    },
  );
}
