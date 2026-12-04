import { describe, expect, it } from "vitest";
import { Secrets } from "../src/secrets.js";

describe("Secrets", () => {
  it("masks a short username inside URL userinfo but not elsewhere", () => {
    const secrets = new Secrets(["admin", "secret99"]);
    expect(secrets.redact("go2rtc: rtsp://admin:secret99@cam:554/stream1")).toBe(
      "go2rtc: rtsp://***:***@cam:554/stream1",
    );
    expect(secrets.redact("administrator ran admin task")).toBe("administrator ran admin task");
  });
});
