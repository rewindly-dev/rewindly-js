/** A suite owns this client from construction through teardown, even if connect fails. */
export interface TestClient<C> {
  close(): Promise<unknown>;
  connect(): Promise<unknown>;
  db: C;
}

/** Use Drizzle's node-postgres or mysql2/promise pool. */
export function drizzle<
  C extends {
    $client: { query(sql: string): Promise<unknown>; end(): Promise<unknown> };
  },
>(db: C): TestClient<C> {
  return {
    db,
    connect: () => db.$client.query("SELECT 1"),
    close: () => db.$client.end(),
  };
}

export function prisma<
  C extends {
    $connect(): Promise<unknown>;
    $disconnect(): Promise<unknown>;
  },
>(db: C): TestClient<C> {
  return { db, connect: () => db.$connect(), close: () => db.$disconnect() };
}

export function sequelize<
  C extends {
    authenticate(): Promise<unknown>;
    close(): Promise<unknown>;
  },
>(db: C): TestClient<C> {
  return { db, connect: () => db.authenticate(), close: () => db.close() };
}

/** A fresh synchronous file handle, e.g. node:sqlite DatabaseSync. */
export function sqlite<C extends { close(): unknown }>(db: C): TestClient<C> {
  return {
    db,
    async connect() {},
    async close() {
      await db.close();
    },
  };
}
