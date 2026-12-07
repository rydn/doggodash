import { defineConfig } from "vitest/config";

// Unit tests need no cameras or child processes. test/integration needs ffmpeg + go2rtc and
// test/real the real cameras; both skip themselves when their preconditions are missing.
// *.int.test.ts run with RUN_INT=1 (the fast set) or RUN_INT=full (also the benchmarks and
// repeated cycles; test/integration/helpers.ts INT_MODE). Every int file has its own ports.
export default defineConfig({
  test: {
    name: "server",
    include: ["test/**/*.test.ts"],
    exclude: ["1", "full"].includes(process.env["RUN_INT"] ?? "") ? [] : ["**/*.int.test.ts"],
  },
});
