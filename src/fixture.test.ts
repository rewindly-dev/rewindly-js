import { beforeAll, afterAll, expect, test, vi } from "vitest";
import { vitestFixture } from "./index.js";

let connection = 0;
const calls: string[] = [];
beforeAll(() => {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(init.method + " " + new URL(url).pathname);
    return Response.json({ restore_tables: [], restore_all_dependents: false });
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  expect(calls).toEqual([
    "GET /healthz",
    "POST /sessions",
    "POST /sessions/16300/setup",
    "POST /sessions/16300/test",
    "POST /sessions/16300/test/end",
    "POST /sessions/16300/test",
    "POST /sessions/16300/test/end",
    "DELETE /sessions/16300",
  ]);
  expect(connection).toBe(0);
});

let count = 0;
const db = vitestFixture(
  { beforeAll, afterAll },
  {
    sqlite: { database: "/tmp/example.sqlite" },
    client: () => ({
      db: { id: ++count },
      async connect() {
        connection++;
      },
      async close() {
        connection--;
      },
    }),
  },
);
const spec = test.extend<{ db: { id: number } }>({ db });
const ids = new Set<number>();
for (const name of ["one", "two"]) {
  spec(`opens a fresh connection for test ${name}`, ({ db }) => {
    expect(connection).toBe(1);
    expect(ids.has(db.id)).toBe(false);
    ids.add(db.id);
  });
}
