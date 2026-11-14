import { defineConfig } from "drizzle-kit";

// Used only by `npm run db:generate`, which writes SQL migrations into ./drizzle.
// Row security, roles and grants are not in the schema file. They live in a
// hand-written migration (see drizzle/*_row_security.sql).
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
