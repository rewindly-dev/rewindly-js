import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { Session, SessionError, type EndTestResult } from "./session.js";
import type { SessionConfig } from "./types.js";

interface RequestLog {
  method: string;
  path: string;
  body: unknown;
  contentType?: string;
  token?: string;
}
const metadata: EndTestResult = { restore_tables: ["app.seeds"], restore_all_dependents: true };
const state = {
  port: 20003,
  state: "testing",
  connected_connections: 2,
  test: "example",
  tables: ["app.seeds"],
  ...metadata,
};
let requests: RequestLog[];
let override: ((log: RequestLog, response: ServerResponse) => boolean) | undefined;
let sockets: Set<unknown>;
let controlPlane: string;
const server = createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    response.destroy(error);
    requestErrors.push(error);
  });
});
const requestErrors: unknown[] = [];

async function handleRequest(request: IncomingMessage, response: ServerResponse) {
  sockets.add(request.socket);
  let body = "";
  for await (const chunk of request) {
    body += chunk.toString();
  }
  const log = {
    method: request.method!,
    path: request.url!,
    body: body ? JSON.parse(body) : undefined,
    contentType: request.headers["content-type"],
    token: request.headers["rewindly-session-token"] as string | undefined,
  };
  requests.push(log);
  if (override?.(log, response)) {
    return;
  }
  if (log.path === "/sessions") {
    response.writeHead(201).end(JSON.stringify({ port: 20003, state: "pending" }));
  } else if (log.path.endsWith("/setup") || log.method === "DELETE") {
    response.writeHead(204).end();
  } else if (log.path.endsWith("/test/end")) {
    response.writeHead(200).end(JSON.stringify(metadata));
  } else if (log.path.endsWith("/test")) {
    response.writeHead(201).end(JSON.stringify(log.body));
  } else {
    response.writeHead(200).end(JSON.stringify(state));
  }
}

beforeEach(async () => {
  requestErrors.length = 0;
  requests = [];
  sockets = new Set();
  override = undefined;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  controlPlane = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  if (requestErrors.length) {
    throw new AggregateError(requestErrors, "Test server request failed");
  }
});

function create(config: Partial<SessionConfig> = {}) {
  return Session.create({
    dbType: "postgres",
    database: "test_worker_3",
    basePort: 20000,
    workerId: 3,
    controlPlane,
    ...config,
  });
}

function respond(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body));
  return true;
}

describe("Session HTTP contract", () => {
  it("creates with worker-local credentials, search path and table exceptions", async () => {
    const session = await create({
      controlPlane: `${controlPlane}/`,
      upstream: "db.test:5432",
      user: "tester",
      password: "secret",
      searchPath: "app,public",
      exceptTables: { seeds: { cached: true }, lookups: { cached: false } },
    });
    expect(requests[1]).toEqual({
      method: "POST",
      path: "/sessions",
      contentType: "application/json",
      body: {
        port: 20003,
        upstream: "db.test:5432",
        database: "test_worker_3",
        user: "tester",
        password: "secret",
        search_path: "app,public",
        except_tables: { seeds: { cached: true }, lookups: { cached: false } },
        passthrough: false,
      },
    });
    expect(session.proxyPort).toBe(20003);
    expect(session.proxyAddr).toBe("127.0.0.1:20003");
  });

  it("uses setup/start/atomic end/delete in order and passes raw metadata", async () => {
    const session = await create();
    await session.setup();
    await session.startTest("test */ with @symbols");
    const restore = vi.fn(async (result: EndTestResult) => {
      expect(requests.at(-1)?.path).toBe("/sessions/20003/test/end");
      expect(result).toEqual(metadata);
    });
    expect(await session.endTest(restore)).toEqual(metadata);
    expect(restore).toHaveBeenCalledOnce();
    expect(await session.status()).toEqual(state);
    await session.close();
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /healthz",
      "POST /sessions",
      "POST /sessions/20003/setup",
      "POST /sessions/20003/test",
      "POST /sessions/20003/test/end",
      "GET /sessions/20003",
      "DELETE /sessions/20003",
    ]);
    expect(requests[3].body).toEqual({ name: "test__with_symbols" });
    expect(requests[2].body).toBeUndefined();
    expect(requests[4].body).toBeUndefined();
  });

  it("surfaces setup preconditions with HTTP status and retains the session", async () => {
    const session = await create();
    override = (log, res) =>
      log.path.endsWith("/test") && respond(res, 412, { error: "Setup not completed" });
    await expect(session.startTest("test")).rejects.toMatchObject({
      name: "SessionError",
      status: 412,
      message: expect.stringContaining("Setup not completed"),
    });
    override = undefined;
    await session.setup();
    await session.startTest("test");
    expect(requests.filter((log) => log.path.endsWith("/test"))).toHaveLength(2);
  });

  it("does not invoke restoration on cleanup failure, and can retry cleanup", async () => {
    const session = await create();
    const restore = vi.fn();
    override = (log, res) =>
      log.path.endsWith("/test/end") && respond(res, 500, { error: "foreign key cleanup failed" });
    await expect(session.endTest(restore)).rejects.toMatchObject({ status: 500 });
    expect(restore).not.toHaveBeenCalled();
    override = undefined;
    await session.endTest(restore);
    expect(restore).toHaveBeenCalledOnce();
  });

  it.each([
    "not-json",
    {},
    { restore_tables: [42], restore_all_dependents: false },
    { restore_tables: [] },
  ])("rejects invalid end metadata (%j) before restoration", async (body) => {
    const session = await create();
    override = (log, res) => log.path.endsWith("/test/end") && respond(res, 200, body);
    const restore = vi.fn();
    await expect(session.endTest(restore)).rejects.toThrow(/Invalid cleanup response/);
    expect(restore).not.toHaveBeenCalled();
  });

  it("propagates and awaits a restoration failure", async () => {
    const session = await create();
    expect(session.lastEndResult).toBeUndefined();
    const error = new Error("restoration");
    await expect(
      session.endTest(async () => {
        await Promise.resolve();
        throw error;
      }),
    ).rejects.toBe(error);
    expect(session.lastEndResult).toEqual(metadata);
    session.lastEndResult!.restore_tables.push("wrong");
    expect(session.lastEndResult).toEqual(metadata);
    const retry = vi.fn(async (_result: EndTestResult) => {});
    await retry(session.lastEndResult!);
    expect(retry).toHaveBeenCalledWith(metadata);
    expect(requests.filter((log) => log.path.endsWith("/test/end"))).toHaveLength(1);
    await session.startTest("next test");
    expect(session.lastEndResult).toBeUndefined();
  });

  it.each(["unavailable", "", "null", "{broken"])(
    "retains HTTP status for nonstandard errors (%s)",
    async (body) => {
      const session = await create();
      override = (log, res) => log.method === "GET" && respond(res, 503, body);
      await expect(session.status()).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining("HTTP 503"),
      });
    },
  );

  it("rejects HTTP redirects without forwarding session credentials", async () => {
    override = (log, res) => {
      if (log.path !== "/sessions") {
        return false;
      }
      res.writeHead(307, { Location: "/redirected" }).end();
      return true;
    };
    await expect(create({ password: "secret" })).rejects.toBeInstanceOf(SessionError);
    expect(requests.map((log) => log.path)).toEqual(["/healthz", "/sessions"]);
  });

  it("reports a failed create without deleting a potentially unrelated session", async () => {
    override = (log, res) =>
      log.path === "/sessions" && respond(res, 409, { error: "Port already in use" });
    await expect(create()).rejects.toBeInstanceOf(SessionError);
    expect(requests.map((log) => log.method)).toEqual(["GET", "POST"]);
  });

  it("rejects a mismatched daemon before sending credentials", async () => {
    override = (log, res) => {
      res.setHeader("rewindly-db-type", "postgres");
      return log.path === "/healthz" && respond(res, 200, "ok");
    };
    await expect(create({ dbType: "mysql" })).rejects.toThrow("expected mysql, received postgres");
    expect(requests.map((log) => log.path)).toEqual(["/healthz"]);
    await (await create()).close();
  });

  it.each([null, "replacement"])(
    "retries a lost delete response with the original token (owner %s)",
    async (replacement) => {
      let owner: string | null = "original";
      override = (log, res) => {
        if (log.path === "/sessions") {
          res.setHeader("Rewindly-Session-Token", owner!);
        }
        if (log.method !== "DELETE") {
          return false;
        }
        if (log.token && log.token !== owner) {
          return respond(res, 412, "session changed");
        }
        owner = null;
        res.destroy();
        return true;
      };
      const session = await create();
      await session.status();
      await expect(session.close()).rejects.toBeInstanceOf(SessionError);
      expect(owner).toBeNull();
      owner = replacement;
      await session.close();
      await session.close();
      expect(owner).toBe(replacement);
      expect(requests.map((log) => log.token)).toEqual([
        undefined,
        undefined,
        undefined,
        "original",
        "original",
      ]);
    },
  );

  it("preserves 412 errors on unconditional deletes", async () => {
    const session = await create();
    override = (log, res) => log.method === "DELETE" && respond(res, 412, "precondition failed");
    await expect(session.close()).rejects.toMatchObject({ status: 412 });
  });

  it("closes once across concurrent/repeated calls and rejects stale handle use", async () => {
    const session = await create();
    await Promise.all([session.close(), session.close()]);
    await session.close();
    await expect(session.setup()).rejects.toThrow("Session is closed");
    await expect(session.startTest("stale")).rejects.toThrow("Session is closed");
    expect(requests.filter((log) => log.method === "DELETE")).toHaveLength(1);
  });

  it("allows close to retry after an HTTP failure", async () => {
    const session = await create();
    override = (log, res) => log.method === "DELETE" && respond(res, 500, "cleanup failed");
    await expect(session.close()).rejects.toMatchObject({ status: 500 });
    override = undefined;
    await session.close();
    expect(requests.filter((log) => log.method === "DELETE")).toHaveLength(2);
  });

  it("bounds response-body stalls with the HTTP timeout", async () => {
    const session = await create({ requestTimeout: 100 });
    override = (log, res) => {
      if (log.method !== "GET") {
        return false;
      }
      res.writeHead(200).write('{"port":');
      return true;
    };
    await expect(session.status()).rejects.toThrow("request timed out after 100ms");
  });

  it("consumes success responses and reuses HTTP connections", async () => {
    const session = await create();
    for (let i = 0; i < 10; i++) {
      await session.status();
    }
    await session.close();
    expect(sockets.size).toBeLessThan(requests.length / 2);
  });
});

describe("driver helpers", () => {
  it.each(["mysql", "postgres"] as const)(
    "encodes %s URL credentials and database names",
    async (dbType) => {
      const session = await create({
        dbType,
        database: "test db 日本語",
        user: "user@host:one",
        password: "p@ss:/?#%",
      });
      const url = new URL(session.dsn());
      expect(decodeURIComponent(url.username)).toBe("user@host:one");
      expect(decodeURIComponent(url.password)).toBe("p@ss:/?#%");
      expect(decodeURIComponent(url.pathname.slice(1))).toBe("test db 日本語");
      expect(url.port).toBe("20003");
      expect(session.connectionOptions()).toMatchObject({
        host: "127.0.0.1",
        port: 20003,
        database: "test db 日本語",
        user: "user@host:one",
        password: "p@ss:/?#%",
      });
      expect(new URL(session.dsn("override", "password")).username).toBe("override");
    },
  );

  it.each([
    ".",
    "..",
    "test/db",
    "test?db",
    "test#db",
    "test;db",
    "test:db",
    "test@db",
    "test&db",
    "test=db",
    "test+db",
    "test$db",
    "test,db",
  ])("rejects ambiguous PostgreSQL database DSNs (%s)", async (database) => {
    const session = await create({ database });
    expect(() => session.dsn()).toThrow("use connectionOptions()");
    expect(session.connectionOptions().database).toBe(database);
  });

  it.each([".", ".."])("rejects normalized MySQL database DSNs (%s)", async (database) => {
    const session = await create({ dbType: "mysql", database });
    expect(() => session.dsn()).toThrow("use connectionOptions()");
  });

  it("preserves PostgreSQL search_path whitespace and backslashes in startup options", async () => {
    const session = await create({ searchPath: '"odd schema", public, "back\\slash"' });
    expect(session.connectionOptions().options).toBe(
      '-c search_path="odd\\ schema",\\ public,\\ "back\\\\slash"',
    );
    expect(new URL(session.dsn()).searchParams.get("options")).toBe(
      session.connectionOptions().options,
    );
    expect(new URL(session.dsn()).searchParams.get("sslmode")).toBe("disable");
    expect(session.connectionOptions().ssl).toBe(false);
  });

  it("keeps MySQL options free of PostgreSQL fields", async () => {
    const session = await create({ dbType: "mysql" });
    expect(session.connectionOptions()).not.toHaveProperty("options");
    expect(session.connectionOptions()).not.toHaveProperty("ssl");
    expect(new URL(session.dsn()).search).toBe("");
  });
});
