import { defineConfig } from "vitest/config";

// Every test opens its own temp-file database; nothing here needs network or child processes.
export default defineConfig({
  test: {
    name: "db",
    include: ["test/**/*.test.ts"],
  },
});
