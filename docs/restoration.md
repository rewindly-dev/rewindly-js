# SQL data restoration

## Restoring mutable SQL rows

Set `baseline` in either suite API to restore updated and deleted seeds.
Use a dedicated connection to the same proxy for its temporary tables.
For example, with a PostgreSQL application pool and two seeded tables:

```typescript
import pg from "pg";
import { registerRewindly } from "rewindly";

const suite = registerRewindly(
  { beforeAll, beforeEach, afterEach, afterAll },
  {
    session: { dbType: "postgres", database: "app_test", user: "test_user" },
    client(s) {
      const db = new pg.Pool(s.connectionOptions());
      return { db, connect: () => db.query("SELECT 1"), close: () => db.end() };
    },
    baseline: {
      tables: ["roles", "users"],
      async connect(s) {
        const connection = new pg.Client(s.connectionOptions());
        await connection.connect();
        return connection;
      },
    },
  },
);
```

For MySQL use `connect: s => mysql.createConnection(s.connectionOptions())`
from `mysql2/promise`. Use transactional tables. Never supply a pool for the
snapshot connection. The suite ends it on shutdown, removing temporary tables.

Rewindly enables primary-key caching for the listed tables and captures their
writable columns after `prepare`. Values stay in the database, preserving
precision. When the daemon reports restoration work, the adapter updates
existing rows and reinserts missing rows across the configured set in one
transaction, parents first. It then awaits any custom `restore` callback.

List every affected table, including children of cascading foreign keys.
Use lowercase, unqualified identifiers, a consistent schema and stable primary
keys. PostgreSQL can defer deferrable cyclic constraints. Unsatisfied immediate
constraints or conflicting unique keys cause rollback and block further tests.
Triggers still run. Use a custom restoration callback for schema-qualified
tables or application-specific ordering. PostgreSQL restores
`GENERATED ALWAYS AS IDENTITY` values when reinserting missing rows and
leaves those columns untouched on existing rows. SQL row snapshots do not
reset sequences or restore DDL.

## Seeds, exclusions, and restoration

`exceptTables` controls table cleanup:

```typescript
const session = await Session.create({
  dbType: "postgres",
  database: "rewindly_js_test_main",
  exceptTables: {
    profiles: { cached: true },
    reference_codes: { cached: false },
  },
});
```

| Configuration                     | End-of-test behavior                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| Table omitted from `exceptTables` | Deletes all rows from a modified table. Use for disposable data.                           |
| `{ cached: true }`                | Caches primary keys during `setup()` and removes rows with keys absent from that baseline. |
| `{ cached: false }`               | Excludes the table from cleanup and restoration metadata entirely. Its writes persist.     |

Every table with `cached: true` needs a usable primary key. If any are
missing, `setup()` rejects with HTTP 400 and lists the affected tables.
Fix the schema before retrying setup.

Primary-key caching preserves baseline row identities. It cannot recover old
column values after an UPDATE or reinsert a deleted baseline row. If tests
mutate initial rows, snapshot their full rows before `setup()` and provide a
data-adapter restoration callback:

```typescript
import { type RestoreCallback, withRewindly } from "rewindly";

const restore: RestoreCallback = async (result) => {
  await restoreSavedBaselineRows(result.restore_tables, result.restore_all_dependents);
};

// Either use an explicit end:
const result = await session.endTest(restore);

// Or pass the callback to a wrapped test:
const wrapped = withRewindly(
  session,
  "updates a profile",
  async () => {
    // Application queries here.
  },
  restore,
);
```

These are alternative ways to end a test; do not call both for one boundary.
The callback receives the end response only after daemon cleanup succeeds. It
must restore rows using database-appropriate types, SQL, and dependency order.
`restore_tables` contains the daemon's normalized identifiers, including engine
quoting (for example `"profiles"` for PostgreSQL or `` `profiles` `` for MySQL)
and schema qualification when present.
Match them to the snapshot's table identifiers rather than comparing only with
bare names.
When `restore_all_dependents` is true, restore the broader dependent-table set;
unknown dependency metadata should also be handled conservatively. The low-level
Session API forwards metadata and awaits the callback. Restoration is complete before the next test begins.

A failed cleanup rejects `endTest()` and does not run the callback. Treat cleanup
or restoration failure as a suite failure and do not continue with a new test
until the database is clean. `close()` removes the proxy session; it cannot replace
an application's baseline-row restoration callback.

`session.lastEndResult` retains a copy of the last successful atomic end response,
including when the restoration callback throws. After fixing that restoration
failure, retry the restoration adapter directly with this metadata; do not send
another `endTest()` for the already-ended boundary. A failed HTTP cleanup does
not produce new metadata. The value is initially undefined and clears when a
new `startTest()` succeeds. The getter returns a defensive copy, so modifying it
cannot change the session's retained result.
