import cluster from "node:cluster";
import { Daemon, type DaemonConfig } from "./daemon.js";
import { type DBType, resolveConfig, type SessionConfig } from "./types.js";

function parseId(value: string, base: number) {
  const id = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(id) || id < base) {
    throw new Error("Invalid Rewindly worker ID");
  }
  return id - base;
}

/** Stable pool slot, not the increasing Vitest file/task ID. */
export function detectWorkerId(env: NodeJS.ProcessEnv = process.env): number {
  if (env.REWINDLY_WORKER_ID !== undefined) {
    return parseId(env.REWINDLY_WORKER_ID, 0);
  }
  const id = env.VITEST_POOL_ID ?? env.JEST_WORKER_ID ?? cluster.worker?.id;
  return id === undefined ? 0 : parseId(String(id), 1);
}

/** Opt in to worker suffixes. Ordinary Session.create never changes database names. */
export function workerConfig<T extends DBType>(
  config: SessionConfig<T>,
  size?: number,
): SessionConfig<T> {
  const workerId = config.workerId ?? detectWorkerId();
  if (size !== undefined && (!Number.isSafeInteger(size) || workerId >= size)) {
    throw new Error("Worker ID exceeds configured pool size");
  }
  if (!config.database) {
    throw new Error("Worker database prefix is required");
  }
  const slot = { ...config, workerId, database: `${config.database}_${workerId}` };
  resolveConfig(slot);
  return slot;
}

export interface WorkerOptions<T extends DBType> {
  /** Explicitly opt into creating and dropping fresh disposable databases. */
  admin?: { query(sql: string): Promise<unknown> };
  /** Supply this to own a daemon. Otherwise use the session's control plane. */
  daemon?: Omit<DaemonConfig, "dbType">;
  initialize?: (slot: SessionConfig<T>) => Promise<void>;
  session: SessionConfig<T>;
  size: number;
}

function databaseName(config: SessionConfig) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(config.database)) {
    throw new Error("Provisioning requires a simple database identifier of at most 63 characters");
  }
  const quote = config.dbType === "postgres" ? '"' : "`";
  return quote + config.database + quote;
}

/** Parent-side setup. Pass the returned session prefix to workers, never the admin. */
export async function startWorkers<T extends DBType>(options: WorkerOptions<T>) {
  const { admin, size } = options;
  if (!Number.isSafeInteger(size) || size < 1) {
    throw new Error("Invalid worker count");
  }
  const session = { ...options.session, workerId: undefined };
  workerConfig({ ...session, workerId: size - 1 });
  const daemon = options.daemon && new Daemon({ ...options.daemon, dbType: session.dbType });
  if (daemon) {
    session.controlPlane = daemon.controlPlaneUrl;
  }

  const owned = new Set<string>();
  let stopping: Promise<void> | undefined;

  function stop() {
    stopping ??= releaseResources().finally(() => {
      stopping = undefined;
    });
    return stopping;
  }

  async function provision(workerId: number) {
    const slot = workerConfig({ ...session, workerId });
    if (admin) {
      const name = databaseName(slot);
      await admin.query(`CREATE DATABASE ${name}`);
      owned.add(name);
    }
    await options.initialize?.(slot);
  }

  async function releaseResources() {
    const errors: unknown[] = [];
    try {
      await daemon?.stop();
    } catch (error) {
      errors.push(error);
    }
    for (const name of owned) {
      try {
        await admin!.query(`DROP DATABASE ${name}`);
        owned.delete(name);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      throw new AggregateError(errors, "Worker shutdown failed");
    }
  }

  try {
    await daemon?.start();
    for (let workerId = 0; workerId < size; workerId++) {
      await provision(workerId);
    }
    return { session, size, stop };
  } catch (error) {
    try {
      await stop();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Worker setup and shutdown failed", {
        cause: cleanup,
      });
    }
    throw error;
  }
}
