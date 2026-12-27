// Jest and Vitest provide globals. Node exposes its own hook names.
const runner = globalThis.describe ? globalThis : require("node:test");
const { afterEach, beforeEach, describe, it } = runner;
const beforeAll = runner.beforeAll ?? runner.before;
const afterAll = runner.afterAll ?? runner.after;
const assert = require("node:assert/strict");
const rw = require("rewindly");
const { PrismaClient } = require("@prisma/client");
const { Sequelize } = require("sequelize");
const { sql } = require("drizzle-orm");

const url = new URL(process.env.DATABASE_URL);
assert.ok(["postgres:", "mysql:"].includes(url.protocol));
const postgres = url.protocol === "postgres:";
const database = url.pathname.slice(1);
assert.match(database, /^rewindly_js_test_[a-z0-9_]+$/);
const dbType = postgres ? "postgres" : "mysql";
const daemon = new rw.Daemon({ dbType, httpAddr: "127.0.0.1:33995" });
const session = {
  dbType,
  database,
  controlPlane: daemon.controlPlaneUrl,
  basePort: 33996,
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  upstream: url.hostname + ":" + (url.port || (postgres ? 5432 : 3306)),
};
const table = "rewindly_js_adapter_events";
beforeAll(async () => {
  await daemon.start();
});
afterAll(async () => {
  await daemon.stop();
});

function makeDrizzle(session) {
  const options = session.connectionOptions();
  if (postgres) {
    const { Pool } = require("pg");
    return rw.drizzle(require("drizzle-orm/node-postgres").drizzle(new Pool(options)));
  }
  const pool = require("mysql2/promise").createPool(options);
  return rw.drizzle(require("drizzle-orm/mysql2").drizzle(pool));
}

function exercise(name, client, execute) {
  describe(name, () => {
    const suite = rw.registerRewindly(runner, {
      session,
      client,
      prepare: async (db) => {
        await execute(db, `CREATE TABLE ${table} (id INT PRIMARY KEY)`);
      },
    });
    describe("tracked writes", () => {
      const query = (statement) => execute(suite.db, statement);
      beforeEach(async () => {
        await query(`INSERT INTO ${table} VALUES (1)`);
      });
      afterEach(async () => {
        await query(`INSERT INTO ${table} VALUES (3)`);
      });
      for (const n of [1, 2]) {
        it(`starts clean on run ${n}`, async () => {
          assert.equal((await query(`SELECT id FROM ${table}`)).length, 1);
          await query(`INSERT INTO ${table} VALUES (2)`);
        });
      }
      afterAll(async () => {
        assert.equal((await query(`SELECT id FROM ${table}`)).length, 0);
        await query(`DROP TABLE ${table}`);
      });
    });
  });
}

exercise(
  "Prisma",
  (s) => rw.prisma(new PrismaClient({ datasourceUrl: s.dsn() })),
  (db, statement) => db.$queryRawUnsafe(statement),
);
exercise(
  "Sequelize",
  (s) => rw.sequelize(new Sequelize(s.dsn(), { logging: false })),
  async (db, statement) => (await db.query(statement))[0],
);
exercise("Drizzle", makeDrizzle, async (db, statement) => {
  const result = await db.execute(sql.raw(statement));
  return postgres ? result.rows : result[0];
});
