import assert from "node:assert/strict";
import {
  DBType,
  Daemon,
  Session,
  SessionError,
  drizzle,
  prisma,
  registerRewindly,
  resolveConfig,
  sanitizeTestName,
  sequelize,
  withRewindly,
} from "rewindly";

assert.equal(DBType.MySQL, "mysql");
assert.equal(DBType.PostgreSQL, "postgres");
assert.equal(typeof Session.create, "function");
assert.equal(new SessionError("example", { status: 409 }).status, 409);
assert.equal(typeof Session.prototype.setup, "function");
assert.equal(typeof Daemon, "function");
assert.equal(typeof withRewindly, "function");
assert.equal(sanitizeTestName("a test / name"), "a_test__name");
assert.equal(
  resolveConfig({ dbType: "postgres", database: "rewindly_js_test_worker", workerId: 2 }).proxyPort,
  15434,
);
for (const adapter of [registerRewindly, prisma, drizzle, sequelize]) {
  assert.equal(typeof adapter, "function");
}
