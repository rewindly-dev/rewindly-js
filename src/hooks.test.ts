import { describe, it, expect, vi } from "vitest";
import { sanitizeTestName, withRewindly } from "./hooks.js";
import type { Session, RestoreCallback } from "./session.js";

describe("sanitizeTestName", () => {
  it("replaces whitespace with underscores", () => {
    expect(sanitizeTestName("my test name")).toBe("my_test_name");
    expect(sanitizeTestName("test\twith\ttabs")).toBe("test_with_tabs");
    expect(sanitizeTestName("test\nwith\nnewlines")).toBe("test_with_newlines");
  });

  it("removes comment terminators", () => {
    expect(sanitizeTestName("test*/name")).toBe("testname");
    expect(sanitizeTestName("test */ name")).toBe("test__name");
  });

  it("removes unsafe characters", () => {
    expect(sanitizeTestName("test;name")).toBe("testname");
    expect(sanitizeTestName("test'name")).toBe("testname");
    expect(sanitizeTestName('test"name')).toBe("testname");
    expect(sanitizeTestName("test`name")).toBe("testname");
  });

  it("preserves Japanese names and combining marks", () => {
    expect(sanitizeTestName("ユーザーを作成")).toBe("ユーザーを作成");
    expect(sanitizeTestName("cafe\u0301 日本語")).toBe("cafe\u0301_日本語");
  });

  it("keeps safe characters", () => {
    expect(sanitizeTestName("test_name")).toBe("test_name");
    expect(sanitizeTestName("test-name")).toBe("test-name");
    expect(sanitizeTestName("test.name")).toBe("test.name");
    expect(sanitizeTestName("test123")).toBe("test123");
  });
});

describe("withRewindly", () => {
  function session() {
    const metadata = { restore_tables: ["seeds"], restore_all_dependents: false };
    const startTest = vi.fn(async (_name: string) => {});
    const endTest = vi.fn(async (restore?: RestoreCallback) => {
      await restore?.(metadata);
      return metadata;
    });
    return { startTest, endTest, metadata, client: { startTest, endTest } as unknown as Session };
  }

  it("awaits restoration before returning the test result", async () => {
    const s = session();
    const order: string[] = [];
    const restore = vi.fn(async (result) => {
      await Promise.resolve();
      expect(result).toBe(s.metadata);
      order.push("restore");
    });
    const result = await withRewindly(
      s.client,
      "test",
      () => {
        order.push("body");
        return 42;
      },
      restore,
    )();
    order.push("returned");
    expect(result).toBe(42);
    expect(order).toEqual(["body", "restore", "returned"]);
    expect(s.startTest).toHaveBeenCalledWith("test");
    expect(s.endTest).toHaveBeenCalledOnce();
  });

  it("does not end a test or run its body when start fails", async () => {
    const s = session();
    const error = new Error("setup missing");
    s.startTest.mockRejectedValueOnce(error);
    const fn = vi.fn();
    await expect(withRewindly(s.client, "test", fn)()).rejects.toBe(error);
    expect(fn).not.toHaveBeenCalled();
    expect(s.endTest).not.toHaveBeenCalled();
  });

  it.each([false, true])("ends the test after a body failure (async=%s)", async (asynchronous) => {
    const s = session();
    const error = new Error("assertion");
    const fn = asynchronous
      ? async () => {
          throw error;
        }
      : () => {
          throw error;
        };
    await expect(withRewindly(s.client, "test", fn)()).rejects.toBe(error);
    expect(s.endTest).toHaveBeenCalledOnce();
  });

  it("preserves both test and cleanup failures", async () => {
    const s = session();
    const testError = new Error("test");
    const cleanupError = new Error("cleanup");
    s.endTest.mockRejectedValueOnce(cleanupError);
    const result = withRewindly(s.client, "test", () => {
      throw testError;
    })();
    await expect(result).rejects.toBeInstanceOf(AggregateError);
    await expect(result).rejects.toHaveProperty("errors", [testError, cleanupError]);
  });

  it("reports a restoration failure after a successful body", async () => {
    const s = session();
    const error = new Error("baseline restore");
    await expect(
      withRewindly(
        s.client,
        "test",
        () => 42,
        () => {
          throw error;
        },
      )(),
    ).rejects.toBe(error);
  });
});
