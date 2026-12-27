# API

```typescript
interface SessionConfig<T extends DBType = DBType> {
  basePort?: number; // Default: 13306 (MySQL) / 15432 (PostgreSQL).
  controlPlane?: string; // Default: http://127.0.0.1:13000
  database: string; // Required; dedicated worker-local test DB.
  dbType: T; // Required; must match the daemon engine.
  exceptTables?: Record<string, { cached: boolean }>;
  passthrough?: boolean; // Diagnostic transport mode; disables isolation.
  password?: string; // Default: ""
  requestTimeout?: number; // HTTP timeout in ms; default: 120000.
  searchPath?: string; // PostgreSQL search path.
  upstream?: string; // Default: 127.0.0.1:3306 / 127.0.0.1:5432
  user?: string; // Default: ""
  workerId?: number; // Non-negative integer; default: 0.
}

interface EndTestResult {
  restore_all_dependents: boolean;
  restore_tables: string[];
}

type RestoreCallback = (result: EndTestResult) => void | Promise<void>;

const session = await Session.create(config);
await session.setup();
await session.startTest(name);
const result = await session.endTest(restore); // restore is optional.
const status = await session.status();
await session.close();

session.dbType;
session.proxyPort;
session.proxyAddr;
session.lastEndResult; // Last successful end metadata, or undefined.
session.dsn(); // Optional user/password overrides.
session.connectionOptions();
```

Public types include `ConnectionOptions`, `DaemonConfig`, `DBType`,
`EndTestResult`, `ErrorResponse`, `ExceptTableConfig`, `MySQLConnectionOptions`,
`PostgreSQLConnectionOptions`, `ResolvedConfig`, `RestoreCallback`,
`SessionConfig` and `SessionState`. Session status retains
the daemon's snake_case fields, including `connected_connections`,
`restore_tables`, and `restore_all_dependents`. `sanitizeTestName(name)` is an
optional naming helper.

Before creating a SQL or SQLite session, the client checks `GET /healthz`.
If the daemon advertises a different engine in `rewindly-db-type`, creation
fails before sending credentials. Older daemons may omit the header.

When creation returns a `Rewindly-Session-Token`, `close()` sends it on
every delete attempt. A conditional delete returning HTTP 412 means the
original session is gone, so the client leaves any replacement untouched
and completes the close. For tokenless sessions such as SQLite, avoid
reusing the session ID until close completes.

Other HTTP failures reject with `SessionError`, which exposes the HTTP `status` when
available. Transport failures retain their underlying `cause`. The client uses
a bounded HTTP request timeout, including setup and cleanup.

The client uses `POST /sessions/{port}/setup` and the atomic
`POST /sessions/{port}/test/end` endpoint. Core also retains
`DELETE /sessions/{port}/test` as a compatibility alias.
