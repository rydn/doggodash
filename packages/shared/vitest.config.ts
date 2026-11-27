import { defineConfig } from "vitest/config";

// *.int.test.ts need ffmpeg or other local tools; they run only with RUN_INT=1.
export default defineConfig({
  test: {
    name: "shared",
    include: ["test/**/*.test.ts"],
    exclude: process.env["RUN_INT"] === "1" ? [] : ["**/*.int.test.ts"],
  },
});
