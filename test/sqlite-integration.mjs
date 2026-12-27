import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Daemon, SQLiteSession, withRewindly } from "../dist/index.mjs";

test("SQLite WAL, body failure, schema and baseline restoration", async () => {
  const daemon = new Daemon({ dbType: "sqlite", httpAddr: "127.0.0.1:33994" });
  const dir = await mkdtemp(join(tmpdir(), "rewindly-js-"));
  const database = join(dir, "test.sqlite");
  let db, session;
  try {
    await daemon.start();
    db = new DatabaseSync(database);
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE events(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO events VALUES (1,'original')",
    );
    session = await SQLiteSession.create({
      database,
      controlPlane: daemon.controlPlaneUrl,
      disconnect() {
        db.close();
        db = undefined;
      },
      reconnect() {
        db = new DatabaseSync(database);
      },
    });
    await session.setup();
    await assert.rejects(
      withRewindly(session, "fails", () => {
        db.exec("DELETE FROM events; DROP TABLE events");
        throw new Error("body");
      })(),
      /body/,
    );
    assert.equal(db.prepare("SELECT name FROM events").get().name, "original");
    await withRewindly(session, "update", () => db.exec("UPDATE events SET name='changed'"))();
    assert.equal(db.prepare("SELECT name FROM events").get().name, "original");
    await session.close();
    assert.equal(db, undefined);
  } finally {
    await session?.close();
    db?.close();
    await daemon.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
