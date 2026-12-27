import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  drizzle,
  type NodeTestHooks,
  prisma,
  registerRewindly,
  type RestoreCallback,
  sequelize,
  Session,
  type TestHooks,
  vitestFixture,
} from "./index.js";

const metadata = { restore_tables: ["users"], restore_all_dependents: true };
const session = { dbType: "postgres", database: "rewindly_js_test_suite" } as const;

describe("Vitest integration", () => {
  const log: string[] = [];
  const record = async (name: string) => {
    log.push(name);
  };
  beforeAll(() => {
    vi.spyOn(Session, "create").mockResolvedValue({
      setup: () => record("setup"),
      startTest: () => record("start"),
      async endTest(restore?: RestoreCallback) {
        await record("end");
        await restore?.(metadata);
        return metadata;
      },
      close: () => record("close"),
    } as unknown as Session);
  });
  afterAll(() => {
    vi.restoreAllMocks();
    expect(log).toEqual([
      "connect",
      "prepare",
      "setup",
      "start",
      "before",
      "body",
      "after",
      "end",
      "restore",
      "disconnect",
      "close",
    ]);
  });

  const suite = registerRewindly(
    { beforeAll, beforeEach, afterEach, afterAll },
    {
      session,
      client: () =>
        prisma({
          $connect: () => record("connect"),
          $disconnect: () => record("disconnect"),
          record,
        }),
      prepare: (db) => db.record("prepare"),
      restore: async (result, db) => {
        expect(result).toBe(metadata);
        await db.record("restore");
      },
    },
  );

  describe("application", () => {
    beforeEach(() => suite.db.record("before"));
    afterEach(() => suite.db.record("after"));
    it("includes application hooks in tracking", async () => {
      expect(log.at(-1)).toBe("before");
      await suite.db.record("body");
    });
  });
});

function captureHooks() {
  const callbacks = {} as Record<keyof TestHooks, () => Promise<void>>;
  const hooks: TestHooks = {
    beforeAll(fn) {
      callbacks.beforeAll = fn;
    },
    beforeEach(fn) {
      callbacks.beforeEach = fn;
    },
    afterEach(fn) {
      callbacks.afterEach = fn;
    },
    afterAll(fn) {
      callbacks.afterAll = fn;
    },
  };
  return { hooks, callbacks };
}

function harness() {
  const { hooks, callbacks } = captureHooks();
  const db = { authenticate: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  const proxy = {
    setup: vi.fn(async () => {}),
    startTest: vi.fn(async (_name: string) => {}),
    endTest: vi.fn(async () => metadata),
    close: vi.fn(async () => {}),
  };
  vi.spyOn(Session, "create").mockResolvedValue(proxy as unknown as Session);
  const suite = registerRewindly(hooks, { session, client: () => sequelize(db) });
  return { ...callbacks, db, proxy, suite };
}

it("keeps both errors when a Vitest fixture body and cleanup fail", async () => {
  const { callbacks, hooks } = captureHooks();
  const body = new Error("body");
  const cleanup = new Error("cleanup");
  const proxy = {
    close: vi.fn(),
    endTest: vi.fn().mockRejectedValue(cleanup),
    setup: vi.fn(),
    startTest: vi.fn(),
  };
  const create = vi.spyOn(Session, "create").mockResolvedValue(proxy as unknown as Session);
  const fixture = vitestFixture(hooks, {
    client: () => sequelize({ authenticate: vi.fn(), close: vi.fn() }),
    session,
  });
  try {
    await callbacks.beforeAll();
    const run = fixture({ task: { name: "failure" } }, async () => {
      throw body;
    });
    await expect(run).rejects.toMatchObject({ errors: [body, cleanup] });
    expect(proxy.endTest).toHaveBeenCalledOnce();
    await callbacks.afterAll();
  } finally {
    create.mockRestore();
  }
});

it("uses the node:test context name unless testName overrides it", async () => {
  const { hooks, callbacks } = captureHooks();
  const startTest = vi.fn();
  const proxy = { setup: vi.fn(), startTest, endTest: vi.fn(), close: vi.fn() };
  const create = vi.spyOn(Session, "create").mockResolvedValue(proxy as unknown as Session);
  const testName = vi.fn<() => string | undefined>().mockReturnValueOnce("custom");
  try {
    registerRewindly(
      {
        before: hooks.beforeAll,
        beforeEach(fn) {
          callbacks.beforeEach = () => fn({ name: "ユーザーを作成" });
        },
        afterEach: hooks.afterEach,
        after: hooks.afterAll,
      } satisfies NodeTestHooks,
      {
        session,
        testName,
        client: () => sequelize({ authenticate: vi.fn(), close: vi.fn() }),
      },
    );
    await callbacks.beforeAll();
    await callbacks.beforeEach();
    await callbacks.afterEach();
    await callbacks.beforeEach();
    await callbacks.afterEach();
    await callbacks.afterAll();
    expect(startTest.mock.calls).toEqual([["custom"], ["ユーザーを作成"]]);
  } finally {
    create.mockRestore();
  }
});

it("captures and restores the MySQL baseline before invoking custom restoration", async () => {
  const { hooks, callbacks } = captureHooks();
  const log: string[] = [];
  const proxy = {
    dbType: "mysql",
    setup: async () => {
      log.push("setup");
    },
    startTest: vi.fn(),
    endTest: async (restore: RestoreCallback) => {
      await restore(metadata);
    },
    close: vi.fn(),
  };
  const create = vi.spyOn(Session, "create").mockResolvedValue(proxy as unknown as Session);
  const snapshot = {
    async query(sql: string) {
      if (sql.includes("information_schema.COLUMNS")) {
        return [
          [
            { field: "id", pk: 1 },
            { field: "name", pk: 0 },
          ],
        ];
      }
      log.push(sql);
    },
    end: vi.fn(),
  };
  registerRewindly(hooks, {
    session: { ...session, dbType: "mysql" },
    client: () => sequelize({ authenticate: vi.fn(), close: vi.fn() }),
    baseline: { tables: ["users"], connect: async () => snapshot },
    prepare: () => {
      log.push("prepare");
    },
    restore: () => {
      log.push("restore");
    },
    testName: () => "custom name",
  });
  try {
    await callbacks.beforeAll();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ exceptTables: { users: { cached: true } } }),
    );
    await callbacks.beforeEach();
    expect(proxy.startTest).toHaveBeenCalledWith("custom name");
    await callbacks.afterEach();
    await callbacks.afterAll();
    expect(snapshot.end).toHaveBeenCalledOnce();
    expect(log).toEqual([
      "prepare",
      expect.stringMatching(/^CREATE TEMPORARY TABLE .* AS SELECT `id`,`name` FROM `users`$/),
      "setup",
      "BEGIN",
      expect.stringMatching(/^UPDATE `users` t JOIN .* ON t.`id`=s.`id` SET t.`name`=s.`name`$/),
      expect.stringContaining("INSERT INTO `users`"),
      "COMMIT",
      "restore",
    ]);
  } finally {
    create.mockRestore();
  }
});

describe("suite failures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("releases both resources once even when authentication and disconnect fail", async () => {
    const h = harness();
    expect(() => h.suite.db).toThrow("unavailable");
    h.db.authenticate.mockRejectedValueOnce(new Error("connect"));
    h.db.close.mockRejectedValueOnce(new Error("close"));
    await expect(h.beforeAll()).rejects.toMatchObject({
      errors: [new Error("connect"), new Error("close")],
    });
    await h.afterAll();
    expect(h.proxy.setup).not.toHaveBeenCalled();
    expect(h.db.close).toHaveBeenCalledOnce();
    expect(h.proxy.close).toHaveBeenCalledOnce();
  });

  it("does not end a failed start", async () => {
    const h = harness();
    await h.beforeAll();
    h.proxy.startTest.mockRejectedValueOnce(new Error("start"));
    await expect(h.beforeEach()).rejects.toThrow("start");
    await h.afterEach();
    expect(h.proxy.endTest).not.toHaveBeenCalled();
    await h.afterAll();
  });

  it("points to skipped cleanup when nested teardown prevents the outer afterEach", async () => {
    const h = harness();
    await h.beforeAll();
    await h.beforeEach();
    await expect(h.beforeEach()).rejects.toThrow(/still active.*failed nested afterEach/);
    expect(h.proxy.startTest).toHaveBeenCalledOnce();
    expect(h.proxy.endTest).not.toHaveBeenCalled();
    await h.afterAll();
    expect(h.proxy.close).toHaveBeenCalledOnce();
  });

  it("blocks reuse after failed cleanup and still closes both resources", async () => {
    const h = harness();
    await h.beforeAll();
    await h.beforeEach();
    expect(h.proxy.startTest).toHaveBeenCalledWith("test_1");
    h.proxy.endTest.mockRejectedValueOnce(new Error("restore"));
    await expect(h.afterEach()).rejects.toThrow("restore");
    await expect(h.beforeEach()).rejects.toThrow("idle");
    await h.afterEach();
    expect(h.proxy.endTest).toHaveBeenCalledOnce();
    await h.afterAll();
    expect(h.db.close).toHaveBeenCalledOnce();
    expect(h.proxy.close).toHaveBeenCalledOnce();
  });
});

it("warms and closes the pool owned by the Drizzle instance", async () => {
  const pool = { query: vi.fn(async () => []), end: vi.fn(async () => {}) };
  const client = drizzle({ $client: pool });
  await client.connect();
  expect(pool.query).toHaveBeenCalledWith("SELECT 1");
  await client.close();
  expect(pool.end).toHaveBeenCalledOnce();
});
