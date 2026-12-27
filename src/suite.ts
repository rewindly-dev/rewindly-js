import type { TestClient } from "./adapters.js";
import { Baseline, type BaselineOptions, cacheTables } from "./baseline.js";
import { runWithCleanup } from "./hooks.js";
import { type EndTestResult, Session, type SessionLifecycle } from "./session.js";
import { type SQLiteConfig, SQLiteSession, validateSQLite } from "./sqlite.js";
import type { DBType, SessionConfig } from "./types.js";

type RegisterHook = (hook: () => Promise<void>) => void;

export interface TestHooks {
  afterAll: RegisterHook;
  afterEach: RegisterHook;
  beforeAll: RegisterHook;
  beforeEach: RegisterHook;
}

/** Pass the named hooks or the namespace from node:test. */
export interface NodeTestHooks {
  after: RegisterHook;
  afterEach: RegisterHook;
  before: RegisterHook;
  beforeEach: (hook: (context: { name: string }) => Promise<void>) => void;
}

interface CommonOptions<C> {
  prepare?: (db: C) => void | Promise<void>;
  restore?: (result: EndTestResult, db: C) => void | Promise<void>;
  testName?: () => string | undefined;
}

export interface SuiteOptions<T extends DBType, C> extends CommonOptions<C> {
  baseline?: BaselineOptions<T>;
  client: (session: Session<T>) => TestClient<C>;
  session: SessionConfig<T>;
}

export interface SQLiteSuiteOptions<C> extends CommonOptions<C> {
  client: (filename: string) => TestClient<C>;
  sqlite: SQLiteConfig;
}

type Options<T extends DBType, C> = SuiteOptions<T, C> | SQLiteSuiteOptions<C>;

function createSuite<T extends DBType, C>(options: Options<T, C>) {
  let session: SessionLifecycle | undefined;
  let client: TestClient<C> | undefined;
  let baseline: Baseline | undefined;
  let state: "unavailable" | "ready" | "active" = "unavailable";
  let sequence = 0;

  async function disconnect() {
    await client?.close();
    client = undefined;
  }

  async function close() {
    state = "unavailable";
    const errors: unknown[] = [];
    // SQLiteSession closes its own client before deleting the file session.
    for (const resource of [
      baseline,
      "sqlite" in options && session ? undefined : client,
      session,
    ]) {
      try {
        await resource?.close();
      } catch (error) {
        errors.push(error);
      }
    }
    baseline = undefined;
    client = undefined;
    session = undefined;
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length) {
      throw new AggregateError(errors, "Client and session close failed");
    }
  }

  async function openSQLite({ sqlite, client: factory }: SQLiteSuiteOptions<C>) {
    validateSQLite(sqlite);
    const reconnect = async () => {
      client = factory(sqlite.database);
      await client.connect();
    };
    // The file must exist before registration.
    await reconnect();
    session = await SQLiteSession.create({ ...sqlite, disconnect, reconnect });
    await options.prepare?.(client!.db);
  }

  async function openProxy({
    session: config,
    client: factory,
    baseline: spec,
  }: SuiteOptions<T, C>) {
    const tables = [...(spec?.tables ?? [])];
    const proxy = await Session.create(spec ? cacheTables(config, tables) : config);
    session = proxy;
    client = factory(proxy);
    await client.connect();
    await options.prepare?.(client.db);
    if (spec) {
      baseline = new Baseline(await spec.connect(proxy), proxy.dbType === "postgres");
      await baseline.capture(tables);
    }
  }

  async function open() {
    try {
      if ("sqlite" in options) {
        await openSQLite(options);
      } else {
        await openProxy(options);
      }
      await session!.setup();
      state = "ready";
    } catch (error) {
      try {
        await close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Suite setup and cleanup failed", {
          cause: cleanupError,
        });
      }
      throw error;
    }
  }

  async function start(name?: string) {
    if (state === "active") {
      throw new Error(
        "A Rewindly test is still active. Check for a failed nested afterEach, concurrent tests or node:test t.test() subtests.",
      );
    }
    if (!session || state !== "ready") {
      throw new Error("Rewindly requires a ready, idle suite");
    }
    state = "unavailable";
    await session.startTest(options.testName?.() || name || `test_${++sequence}`);
    state = "active";
  }

  async function end() {
    if (!session || state !== "active") {
      return;
    }
    state = "unavailable";
    await session.endTest(async (result) => {
      await baseline?.restore(result);
      await options.restore?.(result, client!.db);
    });
    state = "ready";
  }

  const handle = {
    get db() {
      if (!client || state === "unavailable") {
        throw new Error("Rewindly client is unavailable");
      }
      return client.db;
    },
  };
  return { open, start, end, close, handle };
}

/** Register in an outer suite, with all database-writing hooks in nested suites. */
export function registerRewindly<T extends DBType, C>(
  hooks: TestHooks | NodeTestHooks,
  options: SuiteOptions<T, C>,
): { readonly db: C };
export function registerRewindly<C>(
  hooks: TestHooks | NodeTestHooks,
  options: SQLiteSuiteOptions<C>,
): { readonly db: C };
export function registerRewindly<T extends DBType, C>(
  hooks: TestHooks | NodeTestHooks,
  options: Options<T, C>,
) {
  const suite = createSuite(options);
  if ("beforeAll" in hooks) {
    hooks.beforeAll(suite.open);
    hooks.beforeEach(() => suite.start());
    hooks.afterEach(suite.end);
    hooks.afterAll(suite.close);
  } else {
    hooks.before(suite.open);
    hooks.beforeEach((context) => suite.start(context.name));
    hooks.afterEach(suite.end);
    hooks.after(suite.close);
  }
  return suite.handle;
}

type Fixture<C> = (
  context: { task: { name: string } },
  use: (db: C) => Promise<void>,
) => Promise<void>;
type SuiteHooks = Pick<TestHooks, "beforeAll" | "afterAll">;

/** Use as the db fixture of test.extend. Dependent fixtures run inside tracking. */
export function vitestFixture<T extends DBType, C>(
  hooks: SuiteHooks,
  options: SuiteOptions<T, C>,
): Fixture<C>;
export function vitestFixture<C>(hooks: SuiteHooks, options: SQLiteSuiteOptions<C>): Fixture<C>;
export function vitestFixture<T extends DBType, C>(
  hooks: SuiteHooks,
  options: Options<T, C>,
): Fixture<C> {
  const suite = createSuite(options);
  hooks.beforeAll(suite.open);
  hooks.afterAll(suite.close);
  return async ({ task }, use) => {
    await suite.start(task.name);
    await runWithCleanup(() => use(suite.handle.db), suite.end);
  };
}
