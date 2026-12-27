import * as nodeTest from "node:test";
import mysql from "mysql2/promise";
import pg from "pg";
import {
  DBType,
  Daemon,
  SQLiteSession,
  Session,
  SessionError,
  drizzle,
  prisma,
  registerRewindly,
  resolveConfig,
  sequelize,
  startWorkers,
  type ConnectionOptions,
  type DBType as DatabaseType,
  type DaemonConfig,
  type EndTestResult,
  type ErrorResponse,
  type ExceptTableConfig,
  type MySQLConnectionOptions,
  type PostgreSQLConnectionOptions,
  type ResolvedConfig,
  type RestoreCallback,
  type SessionConfig,
  type SessionState,
  type TestHooks,
  vitestFixture,
  withRewindly,
  workerConfig,
} from "rewindly";

const databaseType: DatabaseType = DBType.PostgreSQL;
const table: ExceptTableConfig = { cached: true };
const config: SessionConfig<"postgres"> = {
  dbType: databaseType,
  database: "rewindly_js_test_types",
  exceptTables: { profiles: table, reference_codes: { cached: false } },
  searchPath: "app,public",
  requestTimeout: 120000,
};
const resolved: ResolvedConfig = resolveConfig(config);
const daemonConfig: DaemonConfig = { dbType: DBType.PostgreSQL };
const daemon = new Daemon(daemonConfig);
const shutdown: Promise<void> = daemon.stop();
const error: ErrorResponse = { error: "example" };
const httpStatus: number | undefined = new SessionError("example", { status: 409 }).status;
const metadata: EndTestResult = {
  restore_tables: ["profiles"],
  restore_all_dependents: false,
};
const restore: RestoreCallback = async (result) => {
  const tables: string[] = result.restore_tables;
  const dependents: boolean = result.restore_all_dependents;
  void [tables, dependents];
};

async function consume(session: Session<"postgres">): Promise<EndTestResult> {
  const options: ConnectionOptions<"postgres"> = session.connectionOptions();
  const pgOptions: PostgreSQLConnectionOptions = options;
  const searchPath: string | undefined = options.options;
  const ssl: false | undefined = options.ssl;
  await session.setup();
  const state: SessionState = await session.status();
  const connections: number = state.connected_connections;
  const test: string | null = state.test;
  const result: EndTestResult = await session.endTest(restore);
  const previousResult: EndTestResult | undefined = session.lastEndResult;
  const wrapped: () => Promise<number> = withRewindly(session, "typed test", () => 42, restore);
  void [pgOptions, searchPath, ssl, connections, test, wrapped, previousResult];
  return result;
}

async function driverConsumers(): Promise<void> {
  // Inference must preserve the engine so mysql2 never receives pg's ssl:false.
  const mysqlSession: Session<"mysql"> = await Session.create({
    dbType: DBType.MySQL,
    database: "rewindly_js_test_types",
  });
  const mysqlOptions: MySQLConnectionOptions = mysqlSession.connectionOptions();
  const mysqlPool: mysql.Pool = mysql.createPool(mysqlOptions);
  const [rows] = await mysqlPool.query<mysql.RowDataPacket[]>("SELECT 1");
  const pgSession: Session<"postgres"> = await Session.create(config);
  const pgPool: pg.Pool = new pg.Pool(pgSession.connectionOptions());
  void [rows, pgPool];
}

// Required fields must remain required to TypeScript consumers.
// @ts-expect-error dbType and database are required.
const incomplete: SessionConfig = {};
// @ts-expect-error SQLite uses SQLiteSession, not a proxy.
const unsupported: DatabaseType = "sqlite";
// @ts-expect-error Raw HTTP metadata uses snake_case.
const wrongMetadata: EndTestResult = { restoreTables: [], restoreAllDependents: false };

void [
  resolved,
  shutdown,
  error,
  httpStatus,
  metadata,
  consume,
  driverConsumers,
  newConsumers,
  suites,
  incomplete,
  unsupported,
  wrongMetadata,
];

declare const hooks: TestHooks;
function suites() {
  const suite = registerRewindly(hooks, {
    session: config,
    client: (session) => drizzle({ $client: new pg.Pool(session.connectionOptions()) }),
    prepare: async (db) => {
      await db.$client.query("SELECT 1");
    },
    restore: async (result, db) => {
      await restore(result);
      await db.$client.query("SELECT 1");
    },
  });
  const pool: pg.Pool = suite.db.$client;
  registerRewindly(nodeTest, {
    session: { dbType: "mysql", database: "rewindly_js_test_types" },
    client: (session) => drizzle({ $client: mysql.createPool(session.connectionOptions()) }),
  });
  const client = prisma({ async $connect() {}, async $disconnect() {}, model: 1 });
  const orm = sequelize({ async authenticate() {}, async close() {}, model: 2 });
  void [pool, client.db.model, orm.db.model];
}

async function newConsumers(admin: pg.Client) {
  const workers = await startWorkers({ session: config, size: 2, admin });
  const session = workerConfig(workers.session, workers.size);
  const db = vitestFixture(hooks, {
    session,
    client: (s) => drizzle({ $client: new pg.Pool(s.connectionOptions()) }),
    baseline: {
      tables: ["profiles"],
      async connect(s) {
        const client = new pg.Client(s.connectionOptions());
        await client.connect();
        return client;
      },
    },
  });
  const sqlite = await SQLiteSession.create({
    database: "/tmp/existing.db",
    disconnect() {},
    reconnect() {},
  });
  await withRewindly(sqlite, "example", () => 1)();
  await workers.stop();
  void db;
}
