import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { binaryPath, Daemon, type DaemonConfig } from "./daemon.js";

const daemons: Daemon[] = [];
const servers: Server[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.stop()));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        }),
    ),
  );
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
  vi.unstubAllEnvs();
});

function daemon(config: DaemonConfig): Daemon {
  const instance = new Daemon(config);
  daemons.push(instance);
  return instance;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Missing server port");
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

interface FixtureOptions {
  mode?: "exit" | "never" | "hang" | "unhealthy" | "flood";
  readyDelay?: number;
  exitDelay?: number;
  stopDelay?: number;
  ignoreTerm?: boolean;
}

async function fixture(options: FixtureOptions = {}): Promise<DaemonConfig> {
  const directory = await mkdtemp(join(tmpdir(), "rewindly-daemon-test-"));
  directories.push(directory);
  const path = join(directory, "rewindlyd");
  await writeFile(
    path,
    `#!${process.execPath}
const http = require("node:http");
const options = ${JSON.stringify(options)};
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, list) => {
  if (index % 2 === 0) pairs.push([value, list[index + 1]]);
  return pairs;
}, []));
if (options.mode === "exit") process.exit(7);
if (options.mode === "flood") {
  process.stdout.write("o".repeat(4 * 1024 * 1024));
  process.stderr.write("e".repeat(4 * 1024 * 1024));
}
process.on("SIGTERM", () => {
  if (!options.ignoreTerm) setTimeout(() => process.exit(0), options.stopDelay || 0);
});
if (options.mode === "never") {
  setInterval(() => {}, 1000);
} else {
  const server = http.createServer((request, response) => {
    if (options.mode === "hang") return;
    response.statusCode = options.mode === "unhealthy" ? 503 : 200;
    response.end(request.url === "/args" ? JSON.stringify(args) : "ok");
  });
  server.on("error", () => process.exit(8));
  setTimeout(() => server.listen(Number(args["--http-addr"].split(":").pop()), "127.0.0.1"), options.readyDelay || 0);
  if (options.exitDelay) setTimeout(() => process.exit(0), options.exitDelay);
}
`,
    { mode: 0o755 },
  );
  return {
    binaryPath: path,
    httpAddr: `127.0.0.1:${await freePort()}`,
    waitTimeout: 2000,
    stopTimeout: 250,
  };
}

describe("Daemon configuration", () => {
  it("uses the binary path from the environment", () => {
    vi.stubEnv("REWINDLYD_PATH", "/test/rewindlyd");
    expect(binaryPath()).toBe("/test/rewindlyd");
  });

  it("validates addresses, database engines and deadlines before spawning", () => {
    for (const httpAddr of [
      "127.0.0.1",
      "127.0.0.1:0",
      "127.0.0.1:65536",
      "127.0.0.1:13000/path",
    ]) {
      expect(() => new Daemon({ httpAddr })).toThrow(/httpAddr/);
    }
    expect(new Daemon({ httpAddr: "127.0.0.1:80" }).controlPlaneUrl).toBe("http://127.0.0.1:80");
    expect(new Daemon({ httpAddr: "[::1]:13000" }).controlPlaneUrl).toBe("http://[::1]:13000");
    expect(() => new Daemon({ dbType: "invalid" as DaemonConfig["dbType"] })).toThrow(/dbType/);
    for (const timeout of [0, -1, 1.5, Infinity, NaN, 2147483648]) {
      expect(() => new Daemon({ waitTimeout: timeout })).toThrow(/waitTimeout/);
      expect(() => new Daemon({ stopTimeout: timeout })).toThrow(/stopTimeout/);
    }
    expect(() => new Daemon({ waitTimeout: 1, stopTimeout: 2147483647 })).not.toThrow();
    expect(() => new Daemon({ waitTimeout: 2147483647, stopTimeout: 1 })).not.toThrow();
  });
});

// POSIX executable fixtures exercise actual child-process events, TCP ownership,
// HTTP deadlines and signal handling instead of reproducing them in mocks.
describe.skipIf(process.platform === "win32")("Daemon lifecycle", () => {
  it("terminates its child on parent exit and unregisters the listener", async () => {
    const previous = new Set(process.listeners("exit"));
    const instance = daemon(await fixture());
    await instance.start();
    const added = process.listeners("exit").filter((listener) => !previous.has(listener));
    expect(added).toHaveLength(1);
    added[0](0);
    await vi.waitFor(() => expect(instance.running).toBe(false), { timeout: 2000 });
    expect(process.listeners("exit")).not.toContain(added[0]);
  });

  it("starts with the configured arguments, shares startup and waits for shutdown", async () => {
    const config = await fixture({ readyDelay: 80, stopDelay: 80 });
    const instance = daemon({ ...config, dbType: "postgres", logLevel: "debug" });
    const first = instance.start();
    expect(instance.start()).toBe(first);
    await first;
    expect(instance.running).toBe(true);
    const response = await fetch(`${instance.controlPlaneUrl}/args`);
    expect(await response.json()).toEqual({
      "--http-addr": config.httpAddr,
      "--db-type": "postgres",
      "--log-level": "debug",
    });
    const stopping = instance.stop();
    expect(instance.stop()).toBe(stopping);
    await delay(20);
    expect(instance.running).toBe(true);
    await stopping;
    expect(instance.running).toBe(false);
    await instance.stop();
    await instance.start();
    expect(instance.running).toBe(true);
  });

  it("rejects a missing binary without throwing from a process event", async () => {
    const instance = daemon({
      binaryPath: join(tmpdir(), "rewindly-nonexistent", "rewindlyd"),
      httpAddr: `127.0.0.1:${await freePort()}`,
    });
    await expect(instance.start()).rejects.toThrow(/binary not found/);
    expect(instance.running).toBe(false);
    await instance.stop();
  });

  it("reports early process exit without waiting for the readiness deadline", async () => {
    const instance = daemon(await fixture({ mode: "exit" }));
    await expect(instance.start()).rejects.toThrow(/code 7/);
    expect(instance.running).toBe(false);
  });

  it.each(["never", "hang", "unhealthy"] as const)(
    "cleans up a %s child after the readiness timeout",
    async (mode) => {
      const config = await fixture({ mode });
      const instance = daemon({ ...config, waitTimeout: 200 });
      await expect(instance.start()).rejects.toThrow(/within 200ms/);
      expect(instance.running).toBe(false);
      // The port is reusable only after the failed child has actually exited.
      const samePortReplacement = daemon({ ...(await fixture()), httpAddr: config.httpAddr });
      await samePortReplacement.start();
      expect(samePortReplacement.running).toBe(true);
    },
  );

  it("cancels in-progress startup and permits a subsequent start", async () => {
    const instance = daemon(await fixture({ readyDelay: 200 }));
    const starting = instance.start();
    // eslint-disable-next-line vitest/valid-expect -- Attach before stop() and await after it triggers rejection.
    const rejected = expect(starting).rejects.toThrow(/interrupted by stop/);
    const deadline = Date.now() + 1000;
    while (!instance.running && Date.now() < deadline) {
      await delay(5);
    }
    expect(instance.running).toBe(true);
    await instance.stop();
    await rejected;
    expect(instance.running).toBe(false);
    await instance.start();
    expect(instance.running).toBe(true);
  });

  it("queues a new start until a previous stop has completed", async () => {
    const instance = daemon(await fixture({ stopDelay: 80 }));
    await instance.start();
    const stopped = instance.stop();
    const restarted = instance.start();
    await Promise.all([stopped, restarted]);
    expect(instance.running).toBe(true);
  });

  it("forces shutdown when the owned child ignores SIGTERM", async () => {
    const instance = daemon({ ...(await fixture({ ignoreTerm: true })), stopTimeout: 50 });
    await instance.start();
    await instance.stop();
    expect(instance.running).toBe(false);
  });

  it("updates running after a natural exit and releases ownership listeners", async () => {
    const listeners = process.listenerCount("exit");
    const instance = daemon(await fixture({ exitDelay: 300 }));
    await instance.start();
    expect(instance.running).toBe(true);
    const deadline = Date.now() + 2000;
    while (instance.running && Date.now() < deadline) {
      await delay(20);
    }
    expect(instance.running).toBe(false);
    expect(process.listenerCount("exit")).toBe(listeners);
  });

  it("does not accept or stop another service at the configured address", async () => {
    const server = createServer((_request, response) => response.end("ok"));
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Missing server port");
    }
    const instance = daemon({ ...(await fixture()), httpAddr: `127.0.0.1:${address.port}` });
    await expect(instance.start()).rejects.toThrow(/already in use/);
    await instance.stop();
    expect(await (await fetch(`${instance.controlPlaneUrl}/healthz`)).text()).toBe("ok");
    expect(instance.running).toBe(false);
  });

  it("does not block when the child writes more than the pipe buffer", async () => {
    const instance = daemon(await fixture({ mode: "flood" }));
    await instance.start();
    expect(instance.running).toBe(true);
  });
});
