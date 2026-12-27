import { afterAll, beforeAll, expect, test } from "vitest";
import { createRequire } from "node:module";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Daemon, sqlite, vitestFixture } from "../dist/index.mjs";

const directory = await mkdtemp(join(tmpdir(), "rewindly-fixture-"));
const daemon = new Daemon({ dbType: "sqlite", httpAddr: "127.0.0.1:33993" });
beforeAll(() => daemon.start());
afterAll(async () => {
  await daemon.stop();
  await rm(directory, { recursive: true, force: true });
});

const spec = test.extend({
  db: vitestFixture(
    { beforeAll, afterAll },
    {
      sqlite: { database: join(directory, "test.db"), controlPlane: daemon.controlPlaneUrl },
      client: (filename) => sqlite(new DatabaseSync(filename)),
      prepare(db) {
        db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY)");
      },
    },
  ),
  user: async ({ db }, use) => {
    db.exec("INSERT INTO users VALUES (1)");
    await use(1);
    db.exec("INSERT INTO users VALUES (2)");
  },
});

for (const name of ["first", "second"]) {
  spec(`isolates the ${name} user's fixture data`, ({ db, user }) => {
    expect(user).toBe(1);
    expect(db.prepare("SELECT count(*) AS n FROM users").get().n).toBe(1);
  });
}
