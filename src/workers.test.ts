import cluster from "node:cluster";
import { describe, expect, it, vi } from "vitest";
import { detectWorkerId, startWorkers, workerConfig } from "./index.js";

const session = { dbType: "postgres", database: "test", basePort: 15300 } as const;

describe("worker configuration", () => {
  it("normalizes Jest and Vitest pool slots, allowing explicit zero-based IDs", () => {
    expect(detectWorkerId({ JEST_WORKER_ID: "2" })).toBe(1);
    expect(detectWorkerId({ VITEST_POOL_ID: "3", VITEST_WORKER_ID: "81" })).toBe(2);
    expect(detectWorkerId({ REWINDLY_WORKER_ID: "0", JEST_WORKER_ID: "2" })).toBe(0);
    expect(() => detectWorkerId({ VITEST_POOL_ID: "0" })).toThrow("worker ID");
    expect(() => detectWorkerId({ JEST_WORKER_ID: "1.1" })).toThrow("worker ID");
    expect(workerConfig({ ...session, workerId: 1 }, 2)).toMatchObject({
      database: "test_1",
      workerId: 1,
    });
    expect(() => workerConfig({ ...session, workerId: 2 }, 2)).toThrow("size");
  });

  it("falls back to the one-based cluster ID after runner overrides", () => {
    const original = Object.getOwnPropertyDescriptor(cluster, "worker");
    Object.defineProperty(cluster, "worker", { configurable: true, value: { id: 5 } });
    try {
      expect(detectWorkerId({})).toBe(4);
      expect(detectWorkerId({ JEST_WORKER_ID: "2" })).toBe(1);
    } finally {
      if (original) {
        Object.defineProperty(cluster, "worker", original);
      } else {
        Reflect.deleteProperty(cluster, "worker");
      }
    }
  });

  it("propagates initialization failure and drops only the databases already created", async () => {
    const query = vi.fn(async (_sql: string) => {});
    const failure = new Error("migration failed");
    const initialize = vi.fn(async () => {
      throw failure;
    });
    await expect(startWorkers({ session, size: 2, admin: { query }, initialize })).rejects.toBe(
      failure,
    );
    expect(initialize).toHaveBeenCalledOnce();
    expect(query.mock.calls.flat()).toEqual(['CREATE DATABASE "test_0"', 'DROP DATABASE "test_0"']);
  });

  it("does not drop a pre-existing worker database after partial provisioning", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === 'CREATE DATABASE "test_1"') {
        throw new Error("exists");
      }
    });
    await expect(startWorkers({ session, size: 2, admin: { query } })).rejects.toThrow("exists");
    expect(query.mock.calls.flat()).toEqual([
      'CREATE DATABASE "test_0"',
      'CREATE DATABASE "test_1"',
      'DROP DATABASE "test_0"',
    ]);
  });

  it("shares concurrent shutdown and retries only the failed drop", async () => {
    const query = vi.fn(async (_sql: string) => {});
    const pool = await startWorkers({ admin: { query }, session, size: 2 });
    query.mockClear();
    query.mockRejectedValueOnce(new Error("busy"));

    const results = await Promise.allSettled([pool.stop(), pool.stop()]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(query.mock.calls.flat()).toEqual(['DROP DATABASE "test_0"', 'DROP DATABASE "test_1"']);

    await pool.stop();
    expect(query.mock.calls.flat().slice(2)).toEqual(['DROP DATABASE "test_0"']);
  });

  it("initializes once per slot and retries only failed drops", async () => {
    const query = vi.fn(async (_sql: string) => {});
    const initialize = vi.fn(async () => {});
    const pool = await startWorkers({ session, size: 2, admin: { query }, initialize });
    expect(initialize).toHaveBeenCalledTimes(2);
    query.mockRejectedValueOnce(new Error("busy"));
    await expect(pool.stop()).rejects.toThrow("shutdown");
    await pool.stop();
    await pool.stop();
    expect(query.mock.calls.slice(2).flat()).toEqual([
      'DROP DATABASE "test_0"',
      'DROP DATABASE "test_1"',
      'DROP DATABASE "test_0"',
    ]);
  });
});
