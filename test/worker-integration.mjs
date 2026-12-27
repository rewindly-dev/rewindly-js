// Opt in with a dedicated disposable server and admin DSN. Only freshly
// created databases are used. Each child owns its own proxy session.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import mysql from "mysql2/promise";
import { registerRewindly, startWorkers, workerConfig } from "../dist/index.mjs";
import { mysqlOptions } from "./mysql-options.mjs";

async function connect(engine, options) {
  if (engine === "mysql") {
    return mysql.createConnection(mysqlOptions(options));
  }
  const client = new pg.Client(
    typeof options === "string" ? { connectionString: options } : options,
  );
  await client.connect();
  return client;
}

async function exercise(config) {
  const session = workerConfig(config, 2);
  assert.match(session.database, /^rewindly_js_test_[a-f0-9]{32}_[01]$/);
  const engine = session.dbType;
  const open = (proxy) => connect(engine, proxy.connectionOptions());
  let proxy;
  let other;
  const hooks = {};
  const register = Object.fromEntries(
    ["beforeAll", "beforeEach", "afterEach", "afterAll"].map((name) => [
      name,
      (fn) => {
        hooks[name] = fn;
      },
    ]),
  );
  const suite = registerRewindly(register, {
    session,
    client(s) {
      proxy = s;
      let connection;
      return {
        db: { query: (sql) => connection.query(sql) },
        async connect() {
          connection = await open(s);
        },
        async close() {
          await connection?.end();
        },
      };
    },
    async prepare(db) {
      await db.query(
        "CREATE TABLE parents (id INT PRIMARY KEY, label VARCHAR(50), n DECIMAL(30,4))",
      );
      await db.query(
        "CREATE TABLE children (id INT, pid INT, PRIMARY KEY (id,pid), FOREIGN KEY (pid) REFERENCES parents(id) ON DELETE CASCADE" +
          (engine === "postgres" ? " DEFERRABLE)" : ")"),
      );
      await db.query(
        `INSERT INTO parents VALUES (1,'slot${session.workerId}',12345678901234567890123.4567),(2,'b',NULL)`,
      );
      await db.query("INSERT INTO children VALUES (1,1)");
      await db.query(
        "ALTER TABLE parents ADD COLUMN doubled INT GENERATED ALWAYS AS (id * 2) STORED",
      );
      if (engine === "postgres") {
        await db.query("ALTER TABLE parents ADD COLUMN seq INT GENERATED ALWAYS AS IDENTITY");
        await db.query("ALTER TABLE parents ADD COLUMN child_id INT");
        await db.query(
          "ALTER TABLE parents ADD FOREIGN KEY (child_id,id) REFERENCES children(id,pid) DEFERRABLE INITIALLY DEFERRED",
        );
        await db.query("UPDATE parents SET child_id=1 WHERE id=1");
      }
    },
    baseline: { tables: ["children", "parents"], connect: open },
  });
  async function check() {
    const result = await suite.db.query(
      "SELECT label,n,doubled FROM parents JOIN children ON parents.id=children.pid",
    );
    const rows = engine === "mysql" ? result[0] : result.rows;
    assert.deepEqual(rows, [
      { doubled: 2, label: `slot${session.workerId}`, n: "12345678901234567890123.4567" },
    ]);
    if (engine === "postgres") {
      const identities = await suite.db.query("SELECT seq FROM parents ORDER BY id");
      assert.deepEqual(identities.rows, [{ seq: 1 }, { seq: 2 }]);
    }
    const count = await suite.db.query("SELECT COUNT(*) AS total FROM parents");
    assert.equal(Number((engine === "mysql" ? count[0] : count.rows)[0].total), 2);
  }
  await hooks.beforeAll();
  try {
    other = await open(proxy);
    await hooks.beforeEach();
    await suite.db.query("UPDATE parents SET label='changed', n=1 WHERE id=1");
    await other.query("BEGIN");
    await other.query("INSERT INTO parents (id) VALUES (3)");
    await other.query("COMMIT");
    await other.query("BEGIN");
    await other.query("DELETE FROM parents WHERE id=2");
    await other.query("ROLLBACK");
    await hooks.afterEach();
    await check();
    await hooks.beforeEach();
    await other.query("DELETE FROM parents WHERE id=1");
    await hooks.afterEach();
    await check();
  } finally {
    await other?.end();
    await hooks.afterAll();
  }
}

async function launch(session, id) {
  const child = fork(new URL(import.meta.url), [], {
    env: {
      ...process.env,
      REWINDLY_WORKER_ID: String(id),
      RW_CHILD_CONFIG: JSON.stringify(session),
    },
    execArgv: [],
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
}

async function parent(dbType, dsn) {
  const url = new URL(dsn);
  assert.equal(url.protocol, dbType + ":");
  const admin = await connect(dbType, dsn);
  try {
    const workers = await startWorkers({
      admin,
      size: 2,
      daemon: { httpAddr: "127.0.0.1:33995" },
      session: {
        dbType,
        database: "rewindly_js_test_" + randomUUID().replaceAll("-", ""),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        upstream: url.host,
        basePort: 33996,
      },
    });
    try {
      const results = await Promise.allSettled([0, 1].map((id) => launch(workers.session, id)));
      for (const result of results) {
        if (result.status === "rejected") {
          throw result.reason;
        }
      }
    } finally {
      await workers.stop();
    }
  } finally {
    await admin.end();
  }
}

if (process.env.RW_CHILD_CONFIG) {
  await exercise(JSON.parse(process.env.RW_CHILD_CONFIG));
} else {
  for (const engine of ["mysql", "postgres"]) {
    const dsn = process.env[`REWINDLY_TEST_${engine.toUpperCase()}_ADMIN_DSN`];
    test(engine + " worker isolation and baseline restoration", { skip: !dsn }, () =>
      parent(engine, dsn),
    );
  }
}
