import { afterEach, describe, expect, it, vi } from "vitest";
import { ReconnectError, SQLiteSession } from "./index.js";

const config = () => ({
  database: "/tmp/test.db",
  disconnect: vi.fn(async () => {}),
  reconnect: vi.fn(async () => {}),
});
const result = { restore_tables: [], restore_all_dependents: false };

describe("SQLite sessions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requires absolute files, connection hooks and no proxy options", async () => {
    await expect(SQLiteSession.create({ ...config(), database: ":memory:" })).rejects.toThrow(
      "absolute",
    );
    // @ts-expect-error requires both hooks
    await expect(SQLiteSession.create({ database: "/tmp/test.db" })).rejects.toThrow("hooks");
    const invalid = { ...config(), user: "example" };
    await expect(SQLiteSession.create(invalid)).rejects.toThrow("user");
  });

  it("keeps the reconnect retry available without repeating a successful snapshot", async () => {
    const fetch = vi.fn(async () => Response.json(result));
    vi.stubGlobal("fetch", fetch);
    const hooks = config();
    const session = await SQLiteSession.create(hooks);
    hooks.reconnect.mockRejectedValueOnce(new Error("open"));
    await expect(session.setup()).rejects.toBeInstanceOf(ReconnectError);

    await expect(session.setup()).rejects.toThrow("retryReconnect");
    await expect(session.endTest()).rejects.toThrow("retryReconnect");
    expect(hooks.disconnect).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(3);

    await session.retryReconnect();
    await session.close();
  });

  it("keeps connections closed after a lock failure and retries only the failed operation", async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(result));
    vi.stubGlobal("fetch", fetch);
    const hooks = config();
    const session = await SQLiteSession.create(hooks);
    expect(JSON.parse(String(fetch.mock.calls[1][1].body))).toEqual({
      port: 16300,
      database: hooks.database,
    });
    await expect(session.retryReconnect()).rejects.toThrow("No SQLite reconnect pending");
    await session.setup();
    await session.startTest("locked");
    fetch.mockResolvedValueOnce(new Response("busy", { status: 409 }));
    await expect(session.endTest()).rejects.toThrow("busy");
    expect(hooks.reconnect).toHaveBeenCalledOnce();
    await expect(session.startTest("dirty")).rejects.toThrow("reconnect");
    hooks.reconnect.mockRejectedValueOnce(new Error("open"));
    await expect(session.endTest()).rejects.toBeInstanceOf(ReconnectError);
    expect(session.lastEndResult).toEqual(result);
    expect(hooks.disconnect).toHaveBeenCalledTimes(2);
    await session.retryReconnect();
    await expect(session.retryReconnect()).rejects.toThrow("No SQLite reconnect pending");
    expect(fetch).toHaveBeenCalledTimes(6);
    await session.close();
    await session.close();
    expect(hooks.disconnect).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.at(-1)?.[1].headers).toBeUndefined();
  });
});
