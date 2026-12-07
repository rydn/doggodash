// The evening digest notification (docs/summaries-design.md 3.3): off by default, fires once a
// day at stats.digestHour (stats timezone), deduped and rate-limited through notify, body is the
// deterministic text and survives a restart without a second row.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DIGEST_BODY_MAX, DIGEST_NOTIFY_WINDOW_MS, digestBody } from "../../src/digest/index.js";
import { kindsForToggle, toggleFor } from "../../src/notify/policy.js";
import { dayBounds } from "../../src/stats/time.js";
import {
  type DigestFixture,
  HOUR,
  MIN,
  openDigestFixture,
  putHousehold,
  TODAY,
  TZ,
} from "./fixture.js";

const D0 = dayBounds(TODAY, TZ).startMs;

describe("evening digest", () => {
  let f: DigestFixture;

  beforeEach(() => {
    f = openDigestFixture(D0 + 20 * HOUR + 5 * MIN);
    putHousehold(f.handle, TODAY, { barkEpisodes: 3 });
  });
  afterEach(() => f.cleanup());

  const enable = () => {
    f.settings = { ...f.settings, notify: { ...f.settings.notify, dailyDigest: true } };
  };

  it("is gated by notify.dailyDigest through its own toggle", () => {
    expect(toggleFor("daily_digest")).toBe("dailyDigest");
    expect(kindsForToggle("dailyDigest")).toEqual(["daily_digest"]);
  });

  it("is off by default", async () => {
    expect(f.settings.notify.dailyDigest).toBe(false);
    expect(f.settings.stats.digestHour).toBe(20);
    await f.service.evening();
    expect(f.notified).toEqual([]);
  });

  it("waits for the digest hour", async () => {
    enable();
    f.now = D0 + 19 * HOUR + 59 * MIN;
    await f.service.evening();
    expect(f.notified).toEqual([]);
    f.settings = { ...f.settings, stats: { ...f.settings.stats, digestHour: 21 } };
    f.now = D0 + 20 * HOUR + 30 * MIN;
    await f.service.evening();
    expect(f.notified).toEqual([]);
  });

  it("fires once at the hour with the deterministic text, deduped and rate-limited", async () => {
    enable();
    await f.service.evening();
    await f.service.evening();
    f.now += 2 * HOUR;
    await f.service.evening();
    expect(f.notified).toHaveLength(1);
    const sent = f.notified[0];
    expect(sent).toMatchObject({
      kind: "daily_digest",
      cameraId: null,
      title: "Today in brief",
      priority: 2,
      dedupeKey: `digest:${TODAY}`,
      dedupeWindowMs: DIGEST_NOTIFY_WINDOW_MS,
      rateLimit: { max: 1, windowMs: DIGEST_NOTIFY_WINDOW_MS },
    });
    expect(sent?.body.split("\n")[0]).toBe("So far today: no dogs seen, 3 bark episodes.");
    // A restart the same evening does not store a second row.
    await f.restart().evening();
    expect(f.notified).toHaveLength(1);
    // The next evening fires again.
    f.now += 24 * HOUR;
    await f.service.evening();
    expect(f.notified).toHaveLength(2);
    expect(f.notified[1]?.dedupeKey).toBe("digest:2026-12-08");
  });

  it("never asks the provider for prose while prose is off", async () => {
    enable();
    await f.service.evening();
    expect(f.prose).not.toHaveBeenCalled();
  });

  it("cuts long bodies", () => {
    const body = digestBody({ headline: "x".repeat(3000), lines: [] });
    expect(body).toHaveLength(DIGEST_BODY_MAX);
  });
});
