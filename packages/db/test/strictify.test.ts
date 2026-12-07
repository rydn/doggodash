import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "../src/index.js";
import { strictifySql } from "../src/strictify-sql.js";

const BP = "--> statement-breakpoint";

describe("strictifySql", () => {
  it("adds STRICT to CREATE TABLE only, including drizzle rebuild tables", () => {
    const input = [
      "CREATE TABLE `a` (\n\t`id` integer PRIMARY KEY NOT NULL\n);\n",
      "\nCREATE INDEX `a_id` ON `a` (`id`);",
      "CREATE TABLE `__new_b` (\n\t`id` integer\n);\n",
      "\nINSERT INTO `__new_b`(`id`) SELECT `id` FROM `b`;",
    ].join(BP);
    const { sql, changed } = strictifySql(input);
    expect(changed).toBe(2);
    expect(sql).toContain("\n) STRICT;\n");
    expect(sql.match(/STRICT/g)).toHaveLength(2);
    expect(sql).toContain("CREATE INDEX `a_id` ON `a` (`id`);");
  });

  it("is idempotent and keeps WITHOUT ROWID", () => {
    const once = strictifySql("CREATE TABLE t (k text PRIMARY KEY) WITHOUT ROWID;\n").sql;
    expect(once).toBe("CREATE TABLE t (k text PRIMARY KEY) WITHOUT ROWID, STRICT;\n");
    expect(strictifySql(once)).toEqual({ sql: once, changed: 0 });
  });

  it("leaves virtual tables, triggers and inserts alone", () => {
    const input = [
      "CREATE VIRTUAL TABLE `t_fts` USING fts5(text, content='t', content_rowid='id');\n",
      "\nCREATE TRIGGER `t_ai` AFTER INSERT ON `t` BEGIN\n  INSERT INTO `t_fts`(rowid, text) VALUES (new.id, new.text);\nEND;\n",
      "\nINSERT INTO `t_fts`(`t_fts`) VALUES ('rebuild');\n",
    ].join(BP);
    expect(strictifySql(input)).toEqual({ sql: input, changed: 0 });
  });

  it("sees a CREATE TABLE behind leading comments", () => {
    const { sql, changed } = strictifySql("-- note\n/* more */\nCREATE TABLE t (k text);\n");
    expect(changed).toBe(1);
    expect(sql).toBe("-- note\n/* more */\nCREATE TABLE t (k text) STRICT;\n");
  });

  it("leaves the committed migrations unchanged (they are already strict)", () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(strictifySql(readFileSync(join(MIGRATIONS_DIR, f), "utf8")).changed).toBe(0);
    }
  });
});
