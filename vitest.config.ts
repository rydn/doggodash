import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// Only directories that have a package.json are workspace projects.
const roots = ["apps", "packages", "tools", "spikes"];
const projects = roots.flatMap((root) => {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, "package.json")))
    .map((d) => join(root, d.name));
});

export default defineConfig({
  test: {
    projects,
  },
});
