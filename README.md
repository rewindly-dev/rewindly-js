# rewindly-js

Rewindly cleans up database changes between JavaScript and TypeScript tests.
MySQL and PostgreSQL use a proxy so your application can commit, roll back
and use connection pools as usual. SQLite restores a snapshot of the file.

## Requirements

- Node.js 20.13+ on the 20.x line or Node.js 22+. The example uses Node.js
  24+ for built-in SQLite.
- Use a dedicated test database. For MySQL or PostgreSQL, install your
  driver's package separately (`mysql2` or `pg`).
- The npm distribution includes `rewindlyd` for macOS arm64 and Linux arm64
  and x64. The bundled Linux binaries require glibc 2.17 or later.
  On other platforms, provide a compatible executable via `REWINDLYD_PATH`
  or PATH, or connect to an existing daemon.

## Installation

```bash
npm install --save-dev rewindly
# or
pnpm add -D rewindly
```

## Quick start

Save as `example.mjs` and run `node example.mjs` with port 13000 free.
The example creates a temporary SQLite database and checks that the inserted
row disappears when the test ends.

```js
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Daemon, SQLiteSession, withRewindly } from "rewindly";

const daemon = new Daemon({ dbType: "sqlite" });
const dir = mkdtempSync(join(tmpdir(), "rewindly-"));
const database = join(dir, "test.sqlite");
let db, session;
try {
  await daemon.start();
  db = new DatabaseSync(database);
  db.exec("CREATE TABLE events(id INTEGER PRIMARY KEY)");
  session = await SQLiteSession.create({
    database,
    disconnect() {
      db.close();
      db = undefined;
    },
    reconnect() {
      db = new DatabaseSync(database);
    },
  });
  await session.setup();
  await withRewindly(session, "insert", () => {
    db.exec("INSERT INTO events VALUES (1)");
  })();
  assert.deepEqual(db.prepare("SELECT * FROM events").all(), []);
} finally {
  try {
    await session?.close();
  } finally {
    db?.close();
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
```

## Documentation

- [API reference](docs/api.md)
- [Database drivers, test runners and ORMs](docs/usage.md)
- [Development and releases](docs/development.md)
- [Seed data and restoration](docs/restoration.md)
- [Workers and daemon configuration](docs/workers.md)

## License

[MIT](LICENSE)
