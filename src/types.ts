export const DBType = {
  MySQL: "mysql",
  PostgreSQL: "postgres",
} as const;

export type DBType = (typeof DBType)[keyof typeof DBType];

export interface ExceptTableConfig {
  /** true: preserve setup primary keys; false: exclude all cleanup. */
  cached: boolean;
}

interface BaseConnectionOptions {
  database: string;
  host: string;
  password: string;
  port: number;
  user: string;
}

export interface MySQLConnectionOptions extends BaseConnectionOptions {
  options?: never;
  ssl?: never;
}

export interface PostgreSQLConnectionOptions extends BaseConnectionOptions {
  /** PostgreSQL startup options, including the configured search_path. */
  options?: string;
  /** The PostgreSQL proxy connection uses the local unencrypted protocol. */
  ssl: false;
}

export type ConnectionOptions<T extends DBType = DBType> = T extends typeof DBType.PostgreSQL
  ? PostgreSQLConnectionOptions
  : MySQLConnectionOptions;

export interface SessionConfig<T extends DBType = DBType> {
  /** Base port for proxy (default: auto-detected from dbType) */
  basePort?: number;
  /** Control plane HTTP address (default: "http://127.0.0.1:13000") */
  controlPlane?: string;
  /** Dedicated test database name; each process worker needs its own database. */
  database: string;
  /** Database type; must match the daemon's engine. Use SQLiteSession for file snapshots. */
  dbType: T;
  /** Tables excluded from cleanup, or whose setup primary keys are cached. */
  exceptTables?: Record<string, ExceptTableConfig>;
  /** Diagnostic transport only: disables SQL tracking and cleanup. */
  passthrough?: boolean;
  /** Database password (default: "") */
  password?: string;
  /** Timeout for each HTTP request, including cleanup (default: 120000 ms). */
  requestTimeout?: number;
  /** PostgreSQL search_path for cleanup and driver connection helpers. */
  searchPath?: string;
  /** Upstream database address (default: auto-detected from dbType) */
  upstream?: string;
  /** Database user (default: "") */
  user?: string;
  /** Worker ID for port calculation (default: 0) */
  workerId?: number;
}

export interface ResolvedConfig<T extends DBType = DBType> {
  basePort: number;
  controlPlane: string;
  database: string;
  dbType: T;
  exceptTables: Record<string, ExceptTableConfig>;
  passthrough: boolean;
  password: string;
  proxyPort: number;
  requestTimeout: number;
  searchPath?: string;
  upstream: string;
  user: string;
  workerId: number;
}

export function getDefaultPort(dbType: DBType): number {
  return dbType === DBType.PostgreSQL ? 5432 : 3306;
}

export function getDefaultProxyPort(dbType: DBType): number {
  return dbType === DBType.PostgreSQL ? 15432 : 13306;
}

function copyExceptTables(exceptTables: Record<string, ExceptTableConfig>) {
  if (typeof exceptTables !== "object" || Array.isArray(exceptTables)) {
    throw new Error("exceptTables must be a table configuration map");
  }
  return Object.fromEntries(
    Object.entries(exceptTables).map(([table, value]) => {
      if (!table.trim() || !value || typeof value.cached !== "boolean") {
        throw new Error("exceptTables entries must have a non-empty table name and boolean cached");
      }
      return [table, { cached: value.cached }] as const;
    }),
  );
}

function validateSession(config: SessionConfig) {
  if (!config?.dbType) {
    throw new Error("dbType is required");
  }
  if (config.dbType !== DBType.MySQL && config.dbType !== DBType.PostgreSQL) {
    throw new Error(`Unsupported dbType: ${config.dbType}; use mysql or postgres`);
  }
  if (!config.database) {
    throw new Error("database is required");
  }
  if (typeof config.database !== "string") {
    throw new Error("database must be a string");
  }

  const { dbType, searchPath } = config;
  if (
    searchPath !== undefined &&
    (dbType !== DBType.PostgreSQL || typeof searchPath !== "string" || !searchPath.trim())
  ) {
    throw new Error("searchPath must be a non-empty string for PostgreSQL");
  }
  if (config.passthrough !== undefined && typeof config.passthrough !== "boolean") {
    throw new Error("passthrough must be a boolean");
  }
}

export function resolveConfig<T extends DBType>(config: SessionConfig<T>): ResolvedConfig<T> {
  validateSession(config);
  const { dbType } = config;
  return {
    ...resolveControl(config, getDefaultProxyPort(dbType)),
    database: config.database,
    dbType,
    exceptTables: copyExceptTables(config.exceptTables ?? {}),
    passthrough: config.passthrough ?? false,
    password: config.password ?? "",
    searchPath: config.searchPath,
    upstream: config.upstream ?? `127.0.0.1:${getDefaultPort(dbType)}`,
    user: config.user ?? "",
  };
}

export function resolveControl(
  config: Pick<SessionConfig, "basePort" | "controlPlane" | "requestTimeout" | "workerId">,
  defaultPort: number,
) {
  const workerId = config.workerId ?? 0;
  const basePort = config.basePort ?? defaultPort;
  if (!Number.isSafeInteger(workerId) || workerId < 0) {
    throw new Error("workerId must be a non-negative integer");
  }
  if (
    !Number.isInteger(basePort) ||
    basePort < 1 ||
    basePort > 65535 ||
    basePort + workerId > 65535
  ) {
    throw new Error("basePort and basePort + workerId must be between 1 and 65535");
  }

  const controlPlane = config.controlPlane ?? "http://127.0.0.1:13000";
  const controlUrl = new URL(controlPlane);
  if (!["http:", "https:"].includes(controlUrl.protocol) || /[?#]/.test(controlPlane)) {
    throw new Error("controlPlane must be an HTTP(S) URL without a query or fragment");
  }

  const requestTimeout = config.requestTimeout ?? 120000;
  if (!Number.isInteger(requestTimeout) || requestTimeout < 1 || requestTimeout > 2147483647) {
    throw new Error("requestTimeout must be an integer between 1 and 2147483647 ms");
  }

  return {
    basePort,
    controlPlane: controlPlane.replace(/\/+$/, ""),
    proxyPort: basePort + workerId,
    requestTimeout,
    workerId,
  };
}
