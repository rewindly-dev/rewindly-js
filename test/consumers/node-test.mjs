import assert from "node:assert/strict";
import * as runner from "node:test";
import { registerRewindly, Session } from "rewindly";

const events = [];
runner.mock.method(Session, "create", async () => ({
  async setup() {
    events.push("setup");
  },
  async startTest(name) {
    events.push(name);
  },
  async endTest() {
    events.push("cleanup");
  },
  async close() {
    events.push("close");
  },
}));

runner.describe("node:test integration", () => {
  registerRewindly(runner, {
    session: { database: "rewindly_js_test_hooks", dbType: "postgres" },
    client: () => ({ db: {}, async connect() {}, async close() {} }),
  });

  runner.describe("application hooks", () => {
    runner.beforeEach(() => {
      events.push("seed");
    });
    runner.afterEach(() => {
      events.push("teardown");
    });
    runner.it("insert", () => {
      events.push("body");
    });
  });
});

runner.after(() => runner.mock.restoreAll());

runner.it("finishes nested teardown before cleanup and closes the session", () => {
  assert.deepEqual(events, ["setup", "insert", "seed", "body", "teardown", "cleanup", "close"]);
});
