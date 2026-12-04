#!/usr/bin/env node
// Second half of `pnpm db:generate`: drizzle-kit cannot emit STRICT, so append it to every
// CREATE TABLE in migration files that are not committed yet. Committed migrations are never
// edited; one that lacks STRICT is reported and the script fails.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { strictifySql } from "../src/strictify-sql.ts";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(pkgDir, "migrations");

function trackedMigrations() {
  try {
    const out = execFileSync("git", ["ls-files", "--", "migrations"], {
      cwd: pkgDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return new Set(out.split("\n").filter(Boolean));
  } catch {
    return new Set(); // not a git checkout: treat every file as new
  }
}

const tracked = trackedMigrations();
let failed = false;
const files = readdirSync(migrationsDir)
  .filter((f) => f.endsWith(".sql"))
  .sort();
for (const name of files) {
  const file = join(migrationsDir, name);
  const source = readFileSync(file, "utf8");
  const { sql, changed } = strictifySql(source);
  if (changed === 0) continue;
  if (tracked.has(`migrations/${name}`)) {
    console.error(`strictify: committed migration ${name} has non-STRICT tables; not editing it`);
    failed = true;
    continue;
  }
  writeFileSync(file, sql);
  console.log(`strictify: ${name}: ${changed} table(s) made STRICT`);
}
if (failed) process.exit(1);
