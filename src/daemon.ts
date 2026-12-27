import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { DBType } from "./types.js";

const DEFAULT_BINARY = "rewindlyd";
const MAX_TIMEOUT = 2147483647;

export interface DaemonConfig {
  /** Path to rewindlyd. Defaults to REWINDLYD_PATH, the bundled daemon, then PATH. */
  binaryPath?: string;
  /** Database type (default: "mysql"). */
  dbType?: DBType | "sqlite";
  /** HTTP API address (default: "127.0.0.1:13000"). Must use an unused port. */
  httpAddr?: string;
  /** Log level (default: "info"). Child stdout and stderr are discarded. */
  logLevel?: string;
  /** Shutdown timeout before SIGKILL, in integer milliseconds, 1–2147483647 (default: 5000). */
  stopTimeout?: number;
  /** Readiness timeout in integer milliseconds, 1–2147483647 (default: 10000). */
  waitTimeout?: number;
}

interface ResolvedDaemonConfig {
  binaryPath: string;
  dbType: DBType | "sqlite";
  hostname: string;
  httpAddr: string;
  logLevel: string;
  port: number;
  stopTimeout: number;
  waitTimeout: number;
}

interface ProcessExit {
  code: number | null;
  error?: Error;
  signal: NodeJS.Signals | null;
}

interface OwnedProcess {
  child: ChildProcess;
  completion: Promise<ProcessExit>;
  result: ProcessExit | null;
  stopPromise?: Promise<void>;
}

function parseAddress(httpAddr: string) {
  let address: URL;
  try {
    address = new URL(`http://${httpAddr}`);
  } catch {
    throw new Error("httpAddr must be a host:port address");
  }
  const explicitAddress = /^(?:\[[^\]]+\]|[^:/?#@]+):(\d+)$/.exec(httpAddr);
  const port = Number(explicitAddress?.[1]);
  if (
    address.username ||
    address.password ||
    address.pathname !== "/" ||
    address.search ||
    address.hash ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error("httpAddr must be a host:port address with a port from 1 to 65535");
  }
  return { hostname: address.hostname.replace(/^\[|\]$/g, ""), httpAddr, port };
}

function resolveConfig(config: DaemonConfig): ResolvedDaemonConfig {
  const address = parseAddress(config.httpAddr ?? "127.0.0.1:13000");
  const dbType = config.dbType ?? "mysql";
  if (dbType !== "mysql" && dbType !== "postgres" && dbType !== "sqlite") {
    throw new Error("dbType must be mysql, postgres or sqlite");
  }

  return {
    ...address,
    binaryPath: config.binaryPath ?? binaryPath(),
    dbType,
    logLevel: config.logLevel ?? "info",
    stopTimeout: timeout("stopTimeout", config.stopTimeout ?? 5000),
    waitTimeout: timeout("waitTimeout", config.waitTimeout ?? 10000),
  };
}

function timeout(name: string, value: number) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT) {
    throw new Error(`${name} must be an integer from 1 to ${MAX_TIMEOUT}`);
  }
  return value;
}

/** Resolves REWINDLYD_PATH, the bundled daemon, then PATH. */
export function binaryPath(): string {
  if (process.env.REWINDLYD_PATH !== undefined) {
    return process.env.REWINDLYD_PATH;
  }
  const arch =
    process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  const bundled = join(__dirname, "bin", `rewindlyd-${process.platform}-${arch}`);
  return existsSync(bundled) ? bundled : DEFAULT_BINARY;
}

/**
 * Owns one rewindlyd child process. Share its controlPlaneUrl with workers and
 * let the parent stop it after their sessions have closed. To use an external
 * daemon, configure Session.controlPlane directly instead of starting Daemon.
 */
export class Daemon {
  private readonly config: ResolvedDaemonConfig;
  private readonly ownerPid = process.pid;
  private ownedProcess: OwnedProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private startupAbort: AbortController | null = null;

  constructor(config: DaemonConfig = {}) {
    this.config = resolveConfig(config);
  }

  /** Starts the owned child and waits for readiness. Concurrent calls share startup. */
  start(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise.then(() => this.start());
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.running) {
      return Promise.resolve();
    }
    const controller = new AbortController();
    this.startupAbort = controller;
    this.startPromise = this.startOwned(controller.signal).finally(() => {
      this.startPromise = null;
      this.startupAbort = null;
    });
    return this.startPromise;
  }

  /** Cancels startup and waits for the owned child to exit. Safe to call repeatedly. */
  stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.startupAbort?.abort(new Error("Daemon startup interrupted by stop()"));
    const starting = this.startPromise;
    this.stopPromise = (async () => {
      await starting?.catch(() => undefined);
      const owned = this.ownedProcess;
      if (owned && this.ownerPid === process.pid) {
        await this.stopOwned(owned);
      }
    })().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  /** True while this instance's child is alive, including during shutdown. */
  get running(): boolean {
    return (
      this.ownerPid === process.pid &&
      this.ownedProcess !== null &&
      this.ownedProcess.child.pid !== undefined &&
      this.ownedProcess.result === null
    );
  }

  get controlPlaneUrl(): string {
    return `http://${this.config.httpAddr}`;
  }

  private async startOwned(signal: AbortSignal): Promise<void> {
    // A health response from somebody else's daemon must never make our startup
    // appear successful. Check TCP ownership before launching our child.
    await this.assertPortAvailable();
    signal.throwIfAborted();
    const child = spawn(
      this.config.binaryPath,
      [
        "--http-addr",
        this.config.httpAddr,
        "--log-level",
        this.config.logLevel,
        "--db-type",
        this.config.dbType,
      ],
      { stdio: "ignore" },
    );
    const owned = this.trackChild(child);
    this.ownedProcess = owned;
    try {
      await this.waitForReady(owned, signal);
    } catch (error) {
      try {
        await this.stopOwned(owned);
      } catch (stopError) {
        throw new AggregateError(
          [error, stopError],
          "Daemon startup failed and its child could not be stopped",
          { cause: stopError },
        );
      }
      throw error;
    }
  }

  private assertPortAvailable(): Promise<void> {
    return new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") {
          reject(
            new Error(
              `Daemon HTTP address ${this.config.httpAddr} is already in use; use Session.controlPlane for an externally managed daemon`,
            ),
          );
        } else {
          reject(error);
        }
      });
      probe.listen(this.config.port, this.config.hostname, () => {
        probe.close((error) => (error ? reject(error) : resolve()));
      });
    });
  }

  private trackChild(child: ChildProcess): OwnedProcess {
    let finish!: (result: ProcessExit) => void;
    const owned: OwnedProcess = {
      child,
      completion: new Promise((resolve) => {
        finish = resolve;
      }),
      result: null,
    };
    const onParentExit = () => {
      if (this.ownerPid === process.pid && owned.result === null) {
        child.kill("SIGTERM");
      }
    };
    const complete = (result: ProcessExit) => {
      if (owned.result !== null) {
        return;
      }
      owned.result = result;
      process.removeListener("exit", onParentExit);
      if (this.ownedProcess === owned) {
        this.ownedProcess = null;
      }
      finish(result);
    };
    child.once("exit", (code, signal) => complete({ code, signal }));
    child.on("error", (error) => {
      // A failed spawn has no PID and does not emit exit. Other process errors
      // are handled by the shutdown deadline without throwing from an emitter.
      if (child.pid === undefined) {
        complete({ code: null, signal: null, error });
      }
    });
    process.once("exit", onParentExit);
    return owned;
  }

  private exitError(result: ProcessExit): Error {
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return new Error(
        `rewindlyd binary not found at '${this.config.binaryPath}'. Set REWINDLYD_PATH environment variable to specify the path.`,
      );
    }
    return (
      result.error ??
      new Error(
        `Daemon exited before becoming ready (code ${result.code}, signal ${result.signal})`,
      )
    );
  }

  private async waitForReady(owned: OwnedProcess, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.config.waitTimeout;
    const exited = owned.completion.then((result) => {
      throw this.exitError(result);
    });
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (owned.result !== null) {
        throw this.exitError(owned.result);
      }
      const ready = await Promise.race([
        this.checkHealth(signal, Math.min(500, deadline - Date.now())),
        exited,
      ]);
      signal.throwIfAborted();
      if (owned.result !== null) {
        throw this.exitError(owned.result);
      }
      if (ready && Date.now() < deadline) {
        return;
      }
      await Promise.race([
        this.pause(Math.min(100, Math.max(0, deadline - Date.now())), signal),
        exited,
      ]);
    }
    throw new Error(`Daemon failed to start within ${this.config.waitTimeout}ms`);
  }

  private async checkHealth(signal: AbortSignal, timeout: number): Promise<boolean> {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeout));
    try {
      const response = await fetch(`${this.controlPlaneUrl}/healthz`, {
        signal: controller.signal,
      });
      await response.body?.cancel();
      return response.ok;
    } catch {
      signal.throwIfAborted();
      return false;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  private pause(timeout: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, timeout);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    });
  }

  private stopOwned(owned: OwnedProcess): Promise<void> {
    if (owned.result !== null || this.ownerPid !== process.pid) {
      return Promise.resolve();
    }
    if (owned.stopPromise) {
      return owned.stopPromise;
    }
    owned.stopPromise = (async () => {
      owned.child.kill("SIGTERM");
      if (await this.waitForExit(owned)) {
        return;
      }
      owned.child.kill("SIGKILL");
      if (!(await this.waitForExit(owned))) {
        throw new Error(`Daemon child ${owned.child.pid} did not exit after SIGKILL`);
      }
    })().finally(() => {
      owned.stopPromise = undefined;
    });
    return owned.stopPromise;
  }

  private async waitForExit(owned: OwnedProcess): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        owned.completion.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), this.config.stopTimeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
