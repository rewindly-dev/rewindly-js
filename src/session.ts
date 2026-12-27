import { sanitizeTestName } from "./hooks.js";
import {
  type ConnectionOptions,
  DBType,
  resolveConfig,
  type ResolvedConfig,
  type SessionConfig,
} from "./types.js";

/** Atomic restoration metadata returned after successful daemon cleanup. */
export interface EndTestResult {
  restore_all_dependents: boolean;
  restore_tables: string[];
}

/** A data adapter restores its captured full rows after daemon cleanup. */
export type RestoreCallback = (result: EndTestResult) => void | Promise<void>;

export interface SessionState extends EndTestResult {
  connected_connections: number;
  port: number;
  state: "pending" | "connected" | "testing";
  tables: string[];
  test: string | null;
}

export interface ErrorResponse {
  error: string;
}

export class SessionError extends Error {
  readonly status?: number;
  declare readonly cause?: unknown;

  constructor(message: string, options: { cause?: unknown; status?: number } = {}) {
    super(message, options);
    this.name = "SessionError";
    this.status = options.status;
  }
}

function copyEndResult(result: EndTestResult): EndTestResult {
  return {
    restore_all_dependents: result.restore_all_dependents,
    restore_tables: [...result.restore_tables],
  };
}

function httpError(action: string, status: number, text: string) {
  let detail = text.trim().slice(0, 500);
  try {
    const error = JSON.parse(text) as Partial<ErrorResponse>;
    if (typeof error?.error === "string") {
      detail = error.error;
    }
  } catch {
    // Retain the status and a short excerpt for non-JSON responses.
  }
  return new SessionError(`${action}: HTTP ${status}${detail ? `: ${detail}` : ""}`, { status });
}

function isEndTestResult(value: unknown): value is EndTestResult {
  if (!value || typeof value !== "object") {
    return false;
  }
  const result = value as Partial<EndTestResult>;
  return (
    Array.isArray(result.restore_tables) &&
    result.restore_tables.every((table) => typeof table === "string") &&
    typeof result.restore_all_dependents === "boolean"
  );
}

export abstract class SessionLifecycle {
  #sessionToken: string | null = null;
  private closed = false;
  private closing?: Promise<void>;
  private endResult?: EndTestResult;

  protected constructor(
    private readonly control: Pick<ResolvedConfig, "proxyPort" | "controlPlane" | "requestTimeout">,
  ) {}

  protected async disconnect(_operation: "close" | "endTest" | "setup"): Promise<void> {}
  protected async reconnect(_operation: "setup" | "endTest"): Promise<void> {}

  protected async register(dbType: DBType | "sqlite", body: unknown): Promise<void> {
    const health = await this.request("Daemon health check failed", "/healthz", "GET");
    const engine = health.headers.get("rewindly-db-type");
    if (engine !== null && engine !== dbType) {
      throw new SessionError(
        `Daemon database type mismatch: expected ${dbType}, received ${engine}`,
      );
    }
    const created = await this.request("Failed to create session", "/sessions", "POST", body);
    this.#sessionToken = created.headers.get("Rewindly-Session-Token");
  }

  /** Capture cached primary keys after loading seeds, before the first test. */
  async setup(): Promise<void> {
    await this.disconnect("setup");
    await this.request("Setup failed", `${this.path}/setup`, "POST");
    await this.reconnect("setup");
  }

  /** Start after setup and at least one driver connection through the proxy. */
  async startTest(testName: string): Promise<void> {
    await this.request("Failed to start test", `${this.path}/test`, "POST", {
      name: sanitizeTestName(testName),
    });
    this.endResult = undefined;
  }

  /**
   * Clean tracked rows and return the atomic metadata. If supplied, await the
   * data adapter before returning. A failed cleanup never invokes restore.
   */
  async endTest(restore?: RestoreCallback): Promise<EndTestResult> {
    await this.disconnect("endTest");
    const { text } = await this.request("Cleanup failed", `${this.path}/test/end`, "POST");
    const result = this.decodeJson(text, "cleanup response");
    if (!isEndTestResult(result)) {
      throw new SessionError("Invalid cleanup response: restoration metadata is required");
    }
    this.endResult = copyEndResult(result);
    await this.reconnect("endTest");
    await restore?.(result);
    return result;
  }

  /** Successful end metadata, retained on callback failure and cleared on next start. */
  get lastEndResult(): EndTestResult | undefined {
    return this.endResult && copyEndResult(this.endResult);
  }

  /** Current daemon state, including diagnostic restoration metadata. */
  async status(): Promise<SessionState> {
    const { text } = await this.request("Failed to get session status", this.path, "GET");
    return this.decodeJson(text, "session status") as SessionState;
  }

  /** Delete only this session. Successful close is idempotent. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closing ??= this.deleteSession().finally(() => {
      this.closing = undefined;
    });
    return this.closing;
  }

  private async deleteSession() {
    await this.disconnect("close");
    await this.request("Failed to close session", this.path, "DELETE");
    this.closed = true;
  }

  private get path(): string {
    return `/sessions/${this.control.proxyPort}`;
  }

  private decodeJson(text: string, description: string): unknown {
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new SessionError(`Invalid ${description}: expected JSON`, { cause });
    }
  }

  private async request(action: string, path: string, method: string, body?: unknown) {
    if (this.closed) {
      throw new SessionError("Session is closed");
    }
    const token = method === "DELETE" ? this.#sessionToken : null;
    const { response, text } = await this.send(action, path, method, token, body);
    // A conditional delete returns 412 if the original session is gone or replaced.
    if (!response.ok && !(token && response.status === 412)) {
      throw httpError(action, response.status, text);
    }
    return { headers: response.headers, text };
  }

  private async send(
    action: string,
    path: string,
    method: string,
    token: string | null,
    body?: unknown,
  ) {
    const signal = AbortSignal.timeout(this.control.requestTimeout);
    try {
      const init: RequestInit = { method, redirect: "error", signal };
      if (token) {
        init.headers = { "Rewindly-Session-Token": token };
      }
      if (body !== undefined) {
        init.body = JSON.stringify(body);
        init.headers = { ...init.headers, "Content-Type": "application/json" };
      }
      const response = await fetch(`${this.control.controlPlane}${path}`, init);
      // Drain success and error bodies so fetch can reuse the connection.
      return { response, text: await response.text() };
    } catch (cause) {
      const detail = signal.aborted
        ? `request timed out after ${this.control.requestTimeout}ms`
        : cause instanceof Error
          ? cause.message
          : String(cause);
      throw new SessionError(`${action}: ${detail}`, { cause });
    }
  }
}

export class Session<T extends DBType = DBType> extends SessionLifecycle {
  private constructor(private readonly config: ResolvedConfig<T>) {
    super(config);
  }

  /** Creates a session in an externally or parent-managed daemon. */
  static async create<T extends DBType>(config: SessionConfig<T>): Promise<Session<T>> {
    const session = new Session(resolveConfig(config));
    await session.register(session.dbType, {
      database: session.config.database,
      except_tables: session.config.exceptTables,
      passthrough: session.config.passthrough,
      password: session.config.password,
      port: session.config.proxyPort,
      search_path: session.config.searchPath,
      upstream: session.config.upstream,
      user: session.config.user,
    });
    return session;
  }

  get dbType(): T {
    return this.config.dbType;
  }
  get proxyPort(): number {
    return this.config.proxyPort;
  }
  get proxyAddr(): string {
    return `127.0.0.1:${this.proxyPort}`;
  }

  private postgresOptions(): string | undefined {
    const path = this.config.searchPath;
    // PostgreSQL startup options split on whitespace and honor backslash escapes.
    return path === undefined
      ? undefined
      : `-c search_path=${path.replace(/\\/g, "\\\\").replace(/\s/g, "\\$&")}`;
  }

  /** Driver URL with encoded credentials/database and PostgreSQL startup options. */
  dsn(user = this.config.user, password = this.config.password): string {
    const scheme = this.dbType === DBType.PostgreSQL ? "postgres" : "mysql";
    const url = new URL(
      `${scheme}://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${this.proxyAddr}/${encodeURIComponent(this.config.database)}`,
    );
    // pg uses decodeURI for database paths; mysql2 uses decodeURIComponent.
    // URL dot-segment normalization also makes '.' and '..' ambiguous. Refuse
    // a URL that these drivers would silently resolve to a different database.
    const decodedDatabase =
      this.dbType === DBType.PostgreSQL
        ? decodeURI(url.pathname.slice(1))
        : decodeURIComponent(url.pathname.slice(1));
    if (decodedDatabase !== this.config.database) {
      throw new SessionError(
        "Database name cannot be represented in this driver DSN; use connectionOptions() instead",
      );
    }
    if (this.dbType === DBType.PostgreSQL) {
      url.searchParams.set("sslmode", "disable");
      const options = this.postgresOptions();
      if (options) {
        url.searchParams.set("options", options);
      }
    }
    return url.toString();
  }

  /** Ordinary mysql2/pg driver options; pools may use multiple connections. */
  connectionOptions(
    user = this.config.user,
    password = this.config.password,
  ): ConnectionOptions<T> {
    const options = {
      host: "127.0.0.1",
      port: this.proxyPort,
      database: this.config.database,
      user,
      password,
    };
    if (this.dbType === DBType.PostgreSQL) {
      const startup = this.postgresOptions();
      return {
        ...options,
        ssl: false,
        ...(startup ? { options: startup } : {}),
      } as ConnectionOptions<T>;
    }
    return options as ConnectionOptions<T>;
  }
}
