import { defineConfig } from "drizzle-kit";

// `pnpm db:generate` runs drizzle-kit generate, then scripts/strictify.mjs (adds STRICT).
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/schema.ts",
  out: "./migrations",
  breakpoints: true,
  strict: true,
});
