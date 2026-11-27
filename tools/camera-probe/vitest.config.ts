import { defineConfig } from "vitest/config";

// Unit tests need no cameras, ffmpeg or network. *.int.test.ts need ffmpeg; they run only with RUN_INT=1.
export default defineConfig({
  test: {
    name: "camera-probe",
    include: ["test/**/*.test.ts"],
    exclude: process.env["RUN_INT"] === "1" ? [] : ["**/*.int.test.ts"],
  },
});
