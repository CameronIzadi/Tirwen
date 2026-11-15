import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT, PgTransaction } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { migrate as migratePostgres } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Schema = typeof schema;
/** The database handle. Works the same for hosted Postgres and for the in-process PGlite. */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;
export type Tx = PgTransaction<PgQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;

export interface Database {
  db: Db;
  /** Applies the SQL migrations in ./drizzle. */
  migrate(): Promise<void>;
  close(): Promise<void>;
}

const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

export interface DatabaseOptions {
  /** A Postgres connection string. When absent, an in-process PGlite database is used. */
  url?: string | undefined;
  /** Folder for PGlite's files. When absent, PGlite keeps everything in memory. */
  pgliteDataDir?: string | undefined;
}

export function createDatabase(options: DatabaseOptions = {}): Database {
  if (options.url) {
    // prepare: false keeps this working behind a transaction-mode connection pooler.
    const client = postgres(options.url, {
      prepare: false,
      // The driver prints every notice as a raw object. A repeated migration always sends
      // two that mean nothing ("schema drizzle already exists, skipping" and the same for
      // its table), so those are dropped and any other is kept as one line.
      onnotice: (notice) => {
        if (notice.code !== "42P06" && notice.code !== "42P07") {
          console.warn(`postgres notice ${notice.code}: ${notice.message}`);
        }
      },
    });
    const db = drizzlePostgres(client, { schema });
    return {
      db: db as unknown as Db,
      migrate: () => migratePostgres(db, { migrationsFolder: MIGRATIONS_FOLDER }),
      close: () => client.end({ timeout: 5 }),
    };
  }
  if (options.pgliteDataDir && !options.pgliteDataDir.includes("://")) {
    // PGlite makes the last folder of the path and not the ones above it, and then fails
    // at the first query with ENOENT. An address with a scheme (memory://) names no folder.
    mkdirSync(options.pgliteDataDir, { recursive: true });
  }
  const client = options.pgliteDataDir ? new PGlite(options.pgliteDataDir) : new PGlite();
  const db = drizzlePglite(client, { schema });
  return {
    db: db as unknown as Db,
    migrate: () => migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER }),
    close: () => client.close(),
  };
}
