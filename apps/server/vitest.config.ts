import { defineConfig } from "vitest/config";

// Unit tests need no cameras or child processes. test/integration needs ffmpeg + go2rtc and
// test/real the real cameras; both skip themselves when their preconditions are missing.
export default defineConfig({
  test: {
    name: "server",
    include: ["test/**/*.test.ts"],
    exclude: process.env["RUN_INT"] === "1" ? [] : ["**/*.int.test.ts"],
  },
});
