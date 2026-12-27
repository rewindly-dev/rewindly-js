import mysql from "mysql2/promise";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Session } from "./session.js";

interface ParsedParameters {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl?: unknown;
  options?: string;
}

// These driver internals expose the result of real connection-string parsing.
// The public options accepted by createPool/Client/Pool below have no casts.
function mysqlParameters(pool: mysql.Pool): ParsedParameters {
  return (pool as unknown as { pool: { config: { connectionConfig: ParsedParameters } } }).pool
    .config.connectionConfig;
}

function postgresParameters(client: pg.Client): ParsedParameters {
  return (client as unknown as { connectionParameters: ParsedParameters }).connectionParameters;
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 201 })),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("ordinary driver connection helpers", () => {
  it("infers MySQL options accepted by mysql2 without casts", async () => {
    const session = await Session.create({
      dbType: "mysql",
      database: "テスト db",
      user: "driver:@/%?",
      password: "pass:@/%? #",
      basePort: 21306,
    });
    const options = session.connectionOptions();
    const pool = mysql.createPool(options);
    try {
      expect(options).not.toHaveProperty("ssl");
      expect(options).not.toHaveProperty("options");
      expect(mysqlParameters(pool)).toMatchObject({
        host: "127.0.0.1",
        port: 21306,
        database: "テスト db",
        user: "driver:@/%?",
        password: "pass:@/%? #",
      });
    } finally {
      await pool.end();
    }
  });

  it("mysql2 parses encoded credentials and database names from DSN", async () => {
    const session = await Session.create({
      dbType: "mysql",
      database: "テスト /db?#%",
      user: "driver:@/%?",
      password: "pass:@/%? #",
      basePort: 21306,
    });
    const pool = mysql.createPool(session.dsn());
    try {
      expect(mysqlParameters(pool)).toMatchObject({
        host: "127.0.0.1",
        port: 21306,
        database: "テスト /db?#%",
        user: "driver:@/%?",
        password: "pass:@/%? #",
      });
    } finally {
      await pool.end();
    }
  });

  it("infers PostgreSQL options accepted by pg Client and Pool without casts", async () => {
    const session = await Session.create({
      dbType: "postgres",
      database: "テスト /db?#%",
      user: "driver:@/%?",
      password: "pass:@/%? #",
      basePort: 21432,
      searchPath: '"test schema",public',
    });
    const options = session.connectionOptions();
    const client = new pg.Client(options);
    const pool = new pg.Pool(options);
    try {
      expect(postgresParameters(client)).toMatchObject({
        host: "127.0.0.1",
        port: 21432,
        database: "テスト /db?#%",
        user: "driver:@/%?",
        password: "pass:@/%? #",
        ssl: false,
        options: '-c search_path="test\\ schema",public',
      });
    } finally {
      await pool.end();
    }
  });

  it("pg parses Unicode and spaces in DSN with startup search path and disabled TLS", async () => {
    const session = await Session.create({
      dbType: "postgres",
      database: "テスト db%",
      user: "driver:@/%?",
      password: "pass:@/%? #",
      basePort: 21432,
      searchPath: '"test schema",public',
    });
    const client = new pg.Client({ connectionString: session.dsn() });
    expect(postgresParameters(client)).toMatchObject({
      host: "127.0.0.1",
      port: 21432,
      database: "テスト db%",
      user: "driver:@/%?",
      password: "pass:@/%? #",
      ssl: false,
      options: '-c search_path="test\\ schema",public',
    });
  });

  it("uses connectionOptions for PostgreSQL database names pg cannot decode in a URL", async () => {
    for (const database of ["test/db", "test?db", "test#db"]) {
      const session = await Session.create({ dbType: "postgres", database, user: "tester" });
      expect(() => session.dsn()).toThrow(/connectionOptions/);
      expect(postgresParameters(new pg.Client(session.connectionOptions())).database).toBe(
        database,
      );
    }
  });

  it("rejects dot-only database paths and preserves them in driver options", async () => {
    for (const database of [".", ".."]) {
      const mysqlSession = await Session.create({ dbType: "mysql", database, user: "tester" });
      expect(() => mysqlSession.dsn()).toThrow(/connectionOptions/);
      const pool = mysql.createPool(mysqlSession.connectionOptions());
      try {
        expect(mysqlParameters(pool).database).toBe(database);
      } finally {
        await pool.end();
      }
      const postgresSession = await Session.create({
        dbType: "postgres",
        database,
        user: "tester",
      });
      expect(() => postgresSession.dsn()).toThrow(/connectionOptions/);
      expect(postgresParameters(new pg.Client(postgresSession.connectionOptions())).database).toBe(
        database,
      );
    }
  });
});
