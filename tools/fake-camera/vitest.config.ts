import { defineConfig } from "vitest/config";

// Unit tests need nothing installed. *.int.test.ts start go2rtc + ffmpeg; they run only with RUN_INT=1.
export default defineConfig({
  test: {
    name: "fake-camera",
    include: ["test/**/*.test.ts"],
    exclude: ["1", "full"].includes(process.env["RUN_INT"] ?? "") ? [] : ["**/*.int.test.ts"],
  },
});
