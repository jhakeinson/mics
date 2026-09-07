import { defineConfig } from "drizzle-kit";

// Migrations run over a direct connection: the Neon pooler cannot execute DDL
// reliably in transaction mode.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema/index.ts",
  out: "./src/db/migrations",
  dbCredentials: {
    url: process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL!,
  },
  strict: true,
  verbose: true,
});
