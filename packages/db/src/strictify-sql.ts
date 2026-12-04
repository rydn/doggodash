// drizzle-kit cannot emit STRICT tables, so scripts/strictify.mjs runs this over each new
// migration file. Kept free of imports and type-only syntax beyond annotations so Node can
// load it directly from the .mjs script (type stripping).

const BREAKPOINT = "--> statement-breakpoint";
const CREATE_TABLE = /^\s*CREATE\s+TABLE\b/i;
const ALREADY_STRICT = /\bSTRICT\s*;?\s*$/i;

/** Appends STRICT to every CREATE TABLE statement (including drizzle's `__new_<t>` rebuilds). */
export function strictifySql(source: string): { sql: string; changed: number } {
  let changed = 0;
  const parts = source.split(BREAKPOINT).map((statement) => {
    if (!CREATE_TABLE.test(statement) || ALREADY_STRICT.test(statement)) return statement;
    const match = /\)\s*(WITHOUT\s+ROWID\s*)?;?(\s*)$/i.exec(statement);
    if (!match) {
      throw new Error(`strictify: cannot find the end of: ${statement.trim().slice(0, 80)}`);
    }
    changed += 1;
    const head = statement.slice(0, match.index);
    const options = match[1] ? `${match[1].trim()}, STRICT` : "STRICT";
    return `${head}) ${options};${match[2] ?? ""}`;
  });
  return { sql: parts.join(BREAKPOINT), changed };
}
