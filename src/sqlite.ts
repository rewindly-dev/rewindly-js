import { isAbsolute } from "node:path";
import { SessionError, SessionLifecycle } from "./session.js";
import { resolveControl, type SessionConfig } from "./types.js";

export type SQLiteConfig = Pick<
  SessionConfig,
  "basePort" | "controlPlane" | "database" | "requestTimeout" | "workerId"
>;

export interface SQLiteHooks {
  disconnect(): void | Promise<void>;
  reconnect(): void | Promise<void>;
}

export function validateSQLite(config: SQLiteConfig) {
  if (typeof config.database !== "string" || !isAbsolute(config.database)) {
    throw new Error("SQLite requires an absolute file path");
  }
  for (const key of ["exceptTables", "passthrough", "password", "searchPath", "upstream", "user"]) {
    if (key in config) {
      throw new Error(`SQLite does not support ${key}`);
    }
  }
  return resolveControl(config, 16300);
}

export class ReconnectError extends SessionError {
  constructor(
    readonly operation: "setup" | "endTest",
    cause: unknown,
  ) {
    super(`SQLite ${operation} succeeded but reconnect failed. Retry reconnect only.`, { cause });
    this.name = "ReconnectError";
  }
}

export class SQLiteSession extends SessionLifecycle {
  private disconnected = false;
  private pending?: "setup" | "endTest";

  readonly sessionId: number;

  private constructor(
    private readonly config: SQLiteConfig & SQLiteHooks,
    control: ReturnType<typeof resolveControl>,
  ) {
    super(control);
    this.sessionId = control.proxyPort;
  }

  static async create(config: SQLiteConfig & SQLiteHooks): Promise<SQLiteSession> {
    const control = validateSQLite(config);
    if (typeof config.disconnect !== "function" || typeof config.reconnect !== "function") {
      throw new Error("SQLite requires disconnect and reconnect hooks");
    }
    const session = new SQLiteSession(config, control);
    await session.register("sqlite", { port: session.sessionId, database: config.database });
    return session;
  }

  protected override async disconnect(operation: "close" | "endTest" | "setup") {
    if (this.pending && operation !== "close") {
      throw new SessionError(
        `SQLite ${this.pending} already succeeded. Call retryReconnect() before continuing.`,
      );
    }
    if (!this.disconnected) {
      await this.config.disconnect();
    }
    this.disconnected = true;
  }

  protected override async reconnect(operation: "setup" | "endTest") {
    this.pending = operation;
    // A partially opened connection also needs closing on suite shutdown.
    this.disconnected = false;
    try {
      await this.config.reconnect();
      this.pending = undefined;
    } catch (cause) {
      throw new ReconnectError(operation, cause);
    }
  }

  async retryReconnect() {
    if (this.disconnected || !this.pending) {
      throw new SessionError("No SQLite reconnect pending");
    }
    await this.reconnect(this.pending);
  }

  override async startTest(name: string) {
    if (this.disconnected || this.pending) {
      throw new SessionError("SQLite requires a successful reconnect");
    }
    await super.startTest(name);
  }
}
