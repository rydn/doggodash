import { defineConfig } from "vitest/config";

// *.int.test.ts need ffmpeg or other local tools; they run only with RUN_INT=1.
export default defineConfig({
  test: {
    name: "shared",
    include: ["test/**/*.test.ts"],
    exclude: ["1", "full"].includes(process.env["RUN_INT"] ?? "") ? [] : ["**/*.int.test.ts"],
  },
});
