import type { RestoreCallback, SessionLifecycle } from "./session.js";

/**
 * Sanitizes a test name for use in API calls.
 */
export function sanitizeTestName(testName: string): string {
  return testName.replace(/\s+/g, "_").replace(/[^\p{L}\p{M}\p{N}_.-]/gu, "");
}

/**
 * Wraps a test function with begin/end calls to the session.
 *
 * @example
 * it("creates a user", withRewindly(session, "creates a user", async () => {
 *   // test code here
 * }));
 */
export function withRewindly<T>(
  session: SessionLifecycle,
  testName: string,
  fn: () => T | Promise<T>,
  restore?: RestoreCallback,
): () => Promise<T> {
  return async () => {
    await session.startTest(testName);
    return runWithCleanup(fn, () => session.endTest(restore));
  };
}

/** End a started test exactly once, retaining both errors if cleanup also fails. */
export async function runWithCleanup<T>(
  body: () => T | Promise<T>,
  cleanup: () => Promise<unknown>,
): Promise<T> {
  let result: T;
  try {
    result = await body();
  } catch (testError) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError([testError, cleanupError], "Test and Rewindly cleanup both failed", {
        cause: cleanupError,
      });
    }
    throw testError;
  }
  await cleanup();
  return result;
}
