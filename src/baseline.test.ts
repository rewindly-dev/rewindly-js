import { describe, expect, it, vi } from "vitest";
import { Baseline, cacheTables } from "./baseline.js";

describe("baseline snapshots", () => {
  it("rejects conflicting exclusions and invalid SQL identifiers", () => {
    const config = {
      database: "test",
      dbType: "mysql",
      exceptTables: { users: { cached: false } },
    } as const;
    expect(() => cacheTables(config, ["users"])).toThrow("Excluded");
    expect(() => cacheTables(config, ["other.users"])).toThrow("identifiers");
    expect(cacheTables(config, ["roles"]).exceptTables.roles).toEqual({ cached: true });
  });

  it.each(["mysql", "postgres"])(
    "rejects a %s table without a primary key before capture",
    async (engine) => {
      const columns = [{ field: "label", pk: 0, parent: null }];
      const query = vi.fn(async () => (engine === "postgres" ? { rows: columns } : [columns]));
      const baseline = new Baseline({ query, end: async () => {} }, engine === "postgres");
      await expect(baseline.capture(["items"])).rejects.toThrow(
        "Missing primary key on baseline table items",
      );
      expect(query).toHaveBeenCalledOnce();
    },
  );

  it("preserves PostgreSQL ALWAYS identities on insert and skips them on update", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("pg_attribute")) {
        return {
          rows: [
            { field: "id", pk: 1 },
            { field: "seq", pk: 0, always_identity: true },
            { field: "label", pk: 0, always_identity: false },
          ],
        };
      }
    });
    const baseline = new Baseline({ query, end: async () => {} }, true);
    await baseline.capture(["items"]);
    await baseline.restore({ restore_tables: ["items"], restore_all_dependents: false });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("a.attidentity='a' AS always_identity"),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE "items" t SET "label"=s."label" FROM'),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO "items" ("id","seq","label") OVERRIDING SYSTEM VALUE'),
    );
  });

  it("skips ordinary inserts and rolls back a failed dependent restore", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("pg_attribute")) {
        const parent = sql.includes('"children"') ? "parents" : null;
        return { rows: [{ field: "id", pk: 1, parent }] };
      }
      if (sql.startsWith('INSERT INTO "children"')) {
        throw new Error("constraint");
      }
    });
    const baseline = new Baseline({ query, end: async () => {} }, true);
    await baseline.capture(["children", "parents"]);
    query.mockClear();
    await baseline.restore({ restore_tables: [], restore_all_dependents: false });
    expect(query).not.toHaveBeenCalled();
    await expect(
      baseline.restore({ restore_tables: [], restore_all_dependents: true }),
    ).rejects.toThrow("constraint");
    expect(query.mock.calls.flat()).toEqual([
      "BEGIN",
      "SET CONSTRAINTS ALL DEFERRED",
      expect.stringContaining('INSERT INTO "parents"'),
      expect.stringContaining('INSERT INTO "children"'),
      "ROLLBACK",
    ]);
  });
});
