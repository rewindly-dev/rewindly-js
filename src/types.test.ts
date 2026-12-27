import { describe, expect, it } from "vitest";
import { DBType, getDefaultPort, getDefaultProxyPort, resolveConfig } from "./types.js";

describe("DBType", () => {
  it("has MySQL and PostgreSQL values", () => {
    expect(DBType.MySQL).toBe("mysql");
    expect(DBType.PostgreSQL).toBe("postgres");
  });
});

describe("getDefaultPort", () => {
  it("returns 3306 for MySQL", () => {
    expect(getDefaultPort(DBType.MySQL)).toBe(3306);
  });

  it("returns 5432 for PostgreSQL", () => {
    expect(getDefaultPort(DBType.PostgreSQL)).toBe(5432);
  });
});

describe("getDefaultProxyPort", () => {
  it("returns 13306 for MySQL", () => {
    expect(getDefaultProxyPort(DBType.MySQL)).toBe(13306);
  });

  it("returns 15432 for PostgreSQL", () => {
    expect(getDefaultProxyPort(DBType.PostgreSQL)).toBe(15432);
  });
});

describe("resolveConfig", () => {
  it("throws when dbType or database is not provided", () => {
    // @ts-expect-error JavaScript callers still get runtime validation.
    expect(() => resolveConfig()).toThrow("dbType is required");
    // @ts-expect-error Missing required database.
    expect(() => resolveConfig({ dbType: DBType.MySQL })).toThrow("database is required");
    // @ts-expect-error Missing required engine.
    expect(() => resolveConfig({ database: "mydb" })).toThrow("dbType is required");
  });

  it("uses MySQL defaults", () => {
    const config = resolveConfig({ dbType: DBType.MySQL, database: "mydb" });
    expect(config.dbType).toBe(DBType.MySQL);
    expect(config.controlPlane).toBe("http://127.0.0.1:13000");
    expect(config.upstream).toBe("127.0.0.1:3306");
    expect(config.database).toBe("mydb");
    expect(config.user).toBe("");
    expect(config.password).toBe("");
    expect(config.workerId).toBe(0);
    expect(config.basePort).toBe(13306);
    expect(config.proxyPort).toBe(13306);
  });

  it("uses PostgreSQL defaults", () => {
    const config = resolveConfig({ dbType: DBType.PostgreSQL, database: "mydb" });
    expect(config.dbType).toBe(DBType.PostgreSQL);
    expect(config.upstream).toBe("127.0.0.1:5432");
    expect(config.user).toBe("");
    expect(config.password).toBe("");
    expect(config.basePort).toBe(15432);
    expect(config.proxyPort).toBe(15432);
  });

  it("allows overriding all options", () => {
    const config = resolveConfig({
      dbType: DBType.MySQL,
      controlPlane: "http://192.168.1.1:9000",
      upstream: "db.example.com:3306",
      database: "myapp_test",
      user: "testuser",
      password: "testpass",
      workerId: 5,
      basePort: 20000,
    });

    expect(config.controlPlane).toBe("http://192.168.1.1:9000");
    expect(config.upstream).toBe("db.example.com:3306");
    expect(config.database).toBe("myapp_test");
    expect(config.user).toBe("testuser");
    expect(config.password).toBe("testpass");
    expect(config.workerId).toBe(5);
    expect(config.basePort).toBe(20000);
    expect(config.proxyPort).toBe(20005);
  });

  it("calculates proxyPort from basePort and workerId", () => {
    const config1 = resolveConfig({ dbType: DBType.MySQL, database: "mydb", workerId: 0 });
    expect(config1.proxyPort).toBe(13306);

    const config2 = resolveConfig({ dbType: DBType.MySQL, database: "mydb", workerId: 3 });
    expect(config2.proxyPort).toBe(13309);
  });

  it("requires explicit supported engines for JavaScript callers", () => {
    // @ts-expect-error File sessions have a separate configuration.
    expect(() => resolveConfig({ dbType: "sqlite", database: "/tmp/test.sqlite" })).toThrow(
      "Unsupported dbType",
    );
  });

  it.each([-1, 0.5, NaN, Infinity])("rejects invalid worker ID %s", (workerId) => {
    expect(() => resolveConfig({ dbType: "mysql", database: "test", workerId })).toThrow(
      "workerId",
    );
  });

  it.each([0, -1, 65536, 1.5])("rejects invalid proxy base port %s", (basePort) => {
    expect(() => resolveConfig({ dbType: "postgres", database: "test", basePort })).toThrow(
      "basePort",
    );
  });

  it("rejects a worker port overflow", () => {
    expect(() =>
      resolveConfig({ dbType: "mysql", database: "test", basePort: 65535, workerId: 1 }),
    ).toThrow("basePort");
  });

  it.each([0, -1, 0.5, Infinity, 2147483648])("rejects invalid timeout %s", (requestTimeout) => {
    expect(() => resolveConfig({ dbType: "mysql", database: "test", requestTimeout })).toThrow(
      "requestTimeout",
    );
  });

  it("normalizes options without sharing mutable table config", () => {
    const exceptTables = { seeds: { cached: true }, lookups: { cached: false } };
    const config = resolveConfig({
      dbType: "postgres",
      database: "test",
      exceptTables,
      controlPlane: "http://localhost:13000/",
      searchPath: "app,public",
    });
    exceptTables.seeds.cached = false;
    expect(config.exceptTables.seeds.cached).toBe(true);
    expect(config.controlPlane).toBe("http://localhost:13000");
    expect(config.searchPath).toBe("app,public");
    expect(config.requestTimeout).toBe(120000);
    expect(config.passthrough).toBe(false);
  });

  it("rejects invalid table configuration and non-boolean passthrough", () => {
    expect(() =>
      resolveConfig({
        database: "test",
        dbType: "mysql",
        // @ts-expect-error exceptTables must map table names to configurations.
        exceptTables: ["seeds"],
      }),
    ).toThrow("exceptTables");

    expect(() =>
      resolveConfig({
        database: "test",
        dbType: "mysql",
        // @ts-expect-error cached must be a boolean.
        exceptTables: { seeds: { cached: "true" } },
      }),
    ).toThrow("cached");

    expect(() =>
      resolveConfig({
        database: "test",
        dbType: "mysql",
        // @ts-expect-error passthrough must be a boolean.
        passthrough: "false",
      }),
    ).toThrow("passthrough");
  });

  it.each(["?", "#"])(
    "rejects an empty control URL delimiter %s before appending paths",
    (delimiter) => {
      const controlPlane = `http://localhost:13000/${delimiter}`;
      expect(() => resolveConfig({ controlPlane, database: "test", dbType: "mysql" })).toThrow(
        "controlPlane",
      );
    },
  );

  it("rejects control URL queries and search paths for unsupported engines", () => {
    expect(() =>
      resolveConfig({
        dbType: "mysql",
        database: "test",
        controlPlane: "http://localhost:13000?x=1",
      }),
    ).toThrow("controlPlane");
    expect(() =>
      resolveConfig({ dbType: "mysql", database: "test", searchPath: "public" }),
    ).toThrow("searchPath");
  });
});
