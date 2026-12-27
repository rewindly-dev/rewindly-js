import { randomUUID } from "node:crypto";
import type { EndTestResult, Session } from "./session.js";
import type { DBType, SessionConfig } from "./types.js";

export interface SnapshotConnection {
  end(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
}

export interface BaselineOptions<T extends DBType> {
  /** Open a dedicated, connected pg.Client or mysql2/promise connection. */
  connect(session: Session<T>): Promise<SnapshotConnection>;
  tables: readonly string[];
}

export function cacheTables<T extends DBType>(config: SessionConfig<T>, tables: readonly string[]) {
  const exceptTables = { ...config.exceptTables };
  for (const table of tables) {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table) || table === "__proto__") {
      throw new Error("Baseline tables require simple lowercase identifiers");
    }
    if (exceptTables[table]?.cached === false) {
      throw new Error(`Excluded baseline table: ${table}`);
    }
    exceptTables[table] = { cached: true };
  }
  return { ...config, exceptTables };
}

interface Column {
  always_identity?: boolean;
  field: string;
  parent: string | null;
  pk: number;
}

interface Snapshot {
  copy: string;
  fields: string[];
  keys: string[];
  parents: Set<string>;
  table: string;
  updates: string[];
}

function metadata(postgres: boolean, table: string) {
  if (postgres) {
    return `
    SELECT a.attname AS field, CASE WHEN i.indisprimary THEN 1 ELSE 0 END AS pk,
           a.attidentity='a' AS always_identity, p.relname AS parent
    FROM pg_attribute a
    LEFT JOIN pg_index i ON i.indrelid=a.attrelid AND i.indisprimary
      AND a.attnum=ANY((i.indkey::smallint[])[0:i.indnkeyatts-1])
    LEFT JOIN pg_constraint f ON f.conrelid=a.attrelid AND f.contype='f'
      AND a.attnum=ANY(f.conkey)
    LEFT JOIN pg_class p ON p.oid=f.confrelid
    WHERE a.attrelid='"${table}"'::regclass AND a.attnum>0
      AND NOT a.attisdropped AND a.attgenerated='' ORDER BY a.attnum`;
  }
  return `
    SELECT c.COLUMN_NAME AS field, IF(c.COLUMN_KEY='PRI',1,0) AS pk,
           k.REFERENCED_TABLE_NAME AS parent
    FROM information_schema.COLUMNS c
    LEFT JOIN information_schema.KEY_COLUMN_USAGE k
      ON k.TABLE_SCHEMA=c.TABLE_SCHEMA AND k.TABLE_NAME=c.TABLE_NAME
      AND k.COLUMN_NAME=c.COLUMN_NAME
    WHERE c.TABLE_SCHEMA=DATABASE() AND c.TABLE_NAME='${table}'
      AND c.GENERATION_EXPRESSION='' ORDER BY c.ORDINAL_POSITION`;
}

function parentFirst(tables: Map<string, Snapshot>) {
  const order: Snapshot[] = [];
  const seen = new Set<string>();
  function visit(name: string) {
    const snapshot = tables.get(name);
    if (!snapshot || seen.has(name)) {
      return;
    }
    seen.add(name);
    snapshot.parents.forEach(visit);
    order.push(snapshot);
  }
  tables.forEach((_, name) => visit(name));
  return order;
}

/** Keep values on one server connection, preserving binary, numeric and temporal types. */
export class Baseline {
  private snapshots: Snapshot[] = [];

  constructor(
    private readonly connection: SnapshotConnection,
    private readonly postgres: boolean,
  ) {}

  async capture(tables: readonly string[]) {
    const snapshots = new Map<string, Snapshot>();
    for (const name of new Set(tables)) {
      const snapshot = await this.describe(name);
      await this.connection.query(
        `CREATE TEMPORARY TABLE ${snapshot.copy} AS SELECT ${snapshot.fields.join(",")} FROM ${snapshot.table}`,
      );
      snapshots.set(name, snapshot);
    }
    this.snapshots = parentFirst(snapshots);
  }

  private async describe(name: string): Promise<Snapshot> {
    const result = (await this.connection.query(metadata(this.postgres, name))) as {
      rows: Column[];
      0: Column[];
    };
    const rows = this.postgres ? result.rows : result[0];
    const q = this.postgres ? '"' : "`";
    const quote = (field: string) => q + field.replaceAll(q, q + q) + q;
    // Foreign key joins can repeat a column. Keep every parent but write each field once.
    const columns = [...new Map(rows.map((row) => [row.field, row])).values()];
    const keys = columns.filter((row) => Number(row.pk)).map((row) => quote(row.field));
    if (!keys.length) {
      throw new Error(`Missing primary key on baseline table ${name}`);
    }

    return {
      copy: quote(`rw_snapshot_${randomUUID().replaceAll("-", "")}`),
      fields: columns.map((row) => quote(row.field)),
      keys,
      parents: new Set(rows.flatMap((row) => (row.parent ? [row.parent] : []))),
      table: quote(name),
      updates: columns
        .filter((row) => !Number(row.pk) && !row.always_identity)
        .map((row) => quote(row.field)),
    };
  }

  async restore(result: EndTestResult) {
    if (!result.restore_all_dependents && !result.restore_tables.length) {
      return;
    }
    // Restore the full configured graph, including unobserved cascading changes.
    await this.connection.query("BEGIN");
    try {
      if (this.postgres) {
        await this.connection.query("SET CONSTRAINTS ALL DEFERRED");
      }
      for (const snapshot of this.snapshots) {
        await this.write(snapshot);
      }
      await this.connection.query("COMMIT");
    } catch (error) {
      try {
        await this.connection.query("ROLLBACK");
      } catch (rollback) {
        throw new AggregateError([error, rollback], "Baseline restore and rollback failed", {
          cause: rollback,
        });
      }
      throw error;
    }
  }

  private async write({ table, copy, fields, keys, updates }: Snapshot) {
    const columns = fields.join(",");
    const match = keys.map((key) => `t.${key}=s.${key}`).join(" AND ");
    if (updates.length) {
      const set = updates
        .map((field) => `${this.postgres ? "" : "t."}${field}=s.${field}`)
        .join(",");
      await this.connection.query(
        this.postgres
          ? `UPDATE ${table} t SET ${set} FROM ${copy} s WHERE ${match}`
          : `UPDATE ${table} t JOIN ${copy} s ON ${match} SET ${set}`,
      );
    }
    const identity = this.postgres ? "OVERRIDING SYSTEM VALUE " : "";
    await this.connection.query(
      `INSERT INTO ${table} (${columns}) ${identity}SELECT ${columns} FROM ${copy} s ` +
        `WHERE NOT EXISTS (SELECT 1 FROM ${table} t WHERE ${match})`,
    );
  }

  close() {
    return this.connection.end();
  }
}
