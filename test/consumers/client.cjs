const assert = require("node:assert/strict");
const client = require("rewindly");

assert.equal(client.DBType.MySQL, "mysql");
assert.equal(client.DBType.PostgreSQL, "postgres");
assert.equal(typeof client.Session.create, "function");
assert.equal(new client.SessionError("example", { status: 409 }).status, 409);
assert.equal(typeof client.Session.prototype.setup, "function");
assert.equal(typeof client.Daemon, "function");
assert.equal(typeof client.withRewindly, "function");
assert.equal(client.sanitizeTestName("a test / name"), "a_test__name");
assert.equal(
  client.resolveConfig({ dbType: "postgres", database: "rewindly_js_test_worker", workerId: 2 })
    .proxyPort,
  15434,
);
for (const name of ["registerRewindly", "prisma", "drizzle", "sequelize"]) {
  assert.equal(typeof client[name], "function");
}
