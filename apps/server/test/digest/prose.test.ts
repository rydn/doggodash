// Digest prose (docs/summaries-design.md 8.6): off by default, only with captions on, text only
// with placeholders for names, answers checked (known placeholders, no links, length), stored
// once per day and provider, hidden again after a held-out change, never replacing the facts.
import { DOG_KEY_HIDDEN, digestProse } from "@doggodash/db";
import { DIGEST_PROSE_MAX_LENGTH } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildDigest } from "../../src/digest/build.js";
import {
  acceptProse,
  DIGEST_PROSE_KEEP_DAYS,
  proseInput,
  readProse,
  withPlaceholders,
  writeProse,
} from "../../src/digest/prose.js";
import { HIDDEN_LINE } from "../../src/digest/text.js";
import { addDays, dayBounds } from "../../src/stats/time.js";
import { ProviderUnavailableError } from "../../src/vlm/providers/errors.js";
import { heldOutIdentitySpan, segment } from "../summaries/fixture.js";
import {
  type DigestFixture,
  HOUR,
  MIN,
  NOW,
  openDigestFixture,
  putDay,
  putHousehold,
  TODAY,
  TZ,
  YESTERDAY,
} from "./fixture.js";

const Y0 = dayBounds(YESTERDAY, TZ).startMs;

describe("digest prose", () => {
  let f: DigestFixture;

  beforeEach(() => {
    f = openDigestFixture(NOW);
    putHousehold(f.handle, YESTERDAY, { barkEpisodes: 2 });
    putDay(f.handle, YESTERDAY, f.dogA, { visibleMs: HOUR, activeMs: 40 * MIN });
    putDay(f.handle, YESTERDAY, f.dogB, { visibleMs: HOUR, activeMs: 20 * MIN });
    putDay(f.handle, YESTERDAY, DOG_KEY_HIDDEN, { visibleMs: MIN, activeMs: MIN });
    segment(f, Y0 + 8 * HOUR);
  });
  afterEach(() => f.cleanup());

  const build = (day = YESTERDAY) =>
    buildDigest(f.handle, { settings: f.settings, nowMs: f.now, timezone: TZ }, day);
  const proseOn = () => f.setVlm({ enabled: true, provider: "local", digestProse: true });
  /** Let the background prose call (a resolved mock) finish and its row be written. */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  /** GET digest twice: the first starts the prose without waiting, the second shows it. */
  const digestAfterProse = async (day: string) => {
    await f.service.digest(day);
    await settle();
    return f.service.digest(day);
  };
  const answer = (text: string) => async () => ({
    text,
    model: "test-vlm",
    usage: null,
    bytesSent: 0,
    provider: "local" as const,
  });

  it("replaces names with placeholders and leaves the hidden card out", async () => {
    const built = await build();
    const { facts, tokens } = withPlaceholders(built);
    const input = proseInput(facts);
    expect(input).not.toMatch(/Dog A|Dog B|fake-1|fake-2/);
    expect(input).toContain("[DOG1]: active 40 min.");
    expect(input).toContain("[DOG2]: active 20 min.");
    expect(input).toContain("[CAM1]: 1 min recorded");
    expect(input).not.toContain(HIDDEN_LINE);
    expect([...tokens]).toEqual([
      ["[DOG1]", "Dog A"],
      ["[DOG2]", "Dog B"],
      ["[CAM1]", "fake-1"],
      ["[CAM2]", "fake-2"],
    ]);
  });

  it("accepts only known placeholders, no links and short text", () => {
    const tokens = new Map([
      ["[DOG1]", "Dog A"],
      ["[CAM1]", "Garden"],
    ]);
    expect(acceptProse("  [DOG1] played\nin the [CAM1].  ", tokens)).toBe(
      "Dog A played in the Garden.",
    );
    expect(acceptProse("[DOG3] slept.", tokens)).toBeNull();
    expect(acceptProse("[DOG1 slept.", tokens)).toBeNull();
    expect(acceptProse("See https://example.test/x for more.", tokens)).toBeNull();
    expect(acceptProse("Visit www.example for more.", tokens)).toBeNull();
    expect(acceptProse("Details at example.com today.", tokens)).toBeNull();
    expect(acceptProse("   ", tokens)).toBeNull();
    expect(acceptProse("a".repeat(DIGEST_PROSE_MAX_LENGTH + 1), tokens)).toBeNull();
  });

  it("is off by default and never calls the provider", async () => {
    expect(f.settings.vlm.digestProse).toBe(false);
    const out = await f.service.digest(YESTERDAY);
    expect(out.prose).toBeNull();
    expect(f.prose).not.toHaveBeenCalled();
    // digestProse on but captions off: still nothing.
    f.setVlm({ digestProse: true, enabled: false, provider: "local" });
    expect((await f.service.digest(YESTERDAY)).prose).toBeNull();
    expect(f.prose).not.toHaveBeenCalled();
  });

  it("makes a closed day's prose once, stores it and maps names back", async () => {
    proseOn();
    f.prose.mockImplementation(answer("[DOG1] and [DOG2] had a calm day near [CAM1]."));
    const out = await digestAfterProse(YESTERDAY);
    expect(out.prose).toEqual({
      text: "Dog A and Dog B had a calm day near fake-1.",
      provider: "local",
      model: "test-vlm",
      createdMs: NOW,
    });
    // The facts are unchanged beside it.
    expect(out.headline).toBe("Yesterday: 2 dogs seen, 1 h 1 min active, 2 bark episodes.");
    const [input] = f.prose.mock.calls[0] ?? [];
    expect(input).not.toMatch(/Dog A|Dog B/);
    await f.service.digest(YESTERDAY);
    expect(f.prose).toHaveBeenCalledTimes(1);
    expect(readProse(f.handle, YESTERDAY, "local")?.text).toBe(out.prose?.text);
    // Another provider has its own row.
    expect(readProse(f.handle, YESTERDAY, "gemini")).toBeNull();
  });

  it("answers with the facts at once while a slow prose call runs in the background", async () => {
    proseOn();
    let release: () => void = () => {};
    f.prose.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              text: "[DOG1] rested.",
              model: "test-vlm",
              usage: null,
              bytesSent: 0,
              provider: "local",
            });
        }),
    );
    const started = performance.now();
    const first = await f.service.digest(YESTERDAY);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(first.prose).toBeNull();
    expect(first.headline).toBe("Yesterday: 2 dogs seen, 1 h 1 min active, 2 bark episodes.");
    expect(f.prose).toHaveBeenCalledTimes(1);
    // A second read while the call runs does not start another one.
    expect((await f.service.digest(YESTERDAY)).prose).toBeNull();
    expect(f.prose).toHaveBeenCalledTimes(1);
    release();
    await settle();
    expect((await f.service.digest(YESTERDAY)).prose?.text).toBe("Dog A rested.");
  });

  it("keeps the deterministic text when the provider fails or answers badly", async () => {
    proseOn();
    f.prose.mockRejectedValue(
      new ProviderUnavailableError("the daily Gemini call limit is reached"),
    );
    expect((await f.service.digest(YESTERDAY)).prose).toBeNull();
    // Not retried for the same day and provider in this process (cap accounting).
    expect((await f.service.digest(YESTERDAY)).prose).toBeNull();
    expect(f.prose).toHaveBeenCalledTimes(1);

    const day = addDays(YESTERDAY, -1);
    putHousehold(f.handle, day);
    f.prose.mockImplementation(answer("[DOG9] went to https://example.test."));
    expect((await digestAfterProse(day)).prose).toBeNull();
    expect(readProse(f.handle, day, "local")).toBeNull();
  });

  it("makes today's prose at the evening task only", async () => {
    proseOn();
    putHousehold(f.handle, TODAY);
    expect((await f.service.digest(TODAY)).prose).toBeNull();
    expect(f.prose).not.toHaveBeenCalled();
    f.now = dayBounds(TODAY, TZ).startMs + 20 * HOUR;
    await f.service.evening();
    await f.service.evening();
    expect(f.prose).toHaveBeenCalledTimes(1);
    expect((await f.service.digest(TODAY)).prose?.text).toBe("A calm day.");
    // No notification: dailyDigest is off.
    expect(f.notified).toEqual([]);
  });

  it("hides stored prose after a held-out change over its day", async () => {
    proseOn();
    f.prose.mockImplementation(answer("[DOG1] napped."));
    expect((await digestAfterProse(YESTERDAY)).prose?.text).toBe("Dog A napped.");
    f.now += MIN;
    heldOutIdentitySpan(f, Y0 + HOUR, Y0 + 2 * HOUR);
    f.handle.sqlite.prepare("UPDATE identity_spans SET updated_ms = ?").run(f.now);
    f.now += MIN;
    f.prose.mockImplementation(answer("A dog napped."));
    const out = await digestAfterProse(YESTERDAY);
    // The old row is dropped and a blind-safe one is made once.
    expect(out.prose?.text).toBe("A dog napped.");
    expect(f.prose).toHaveBeenCalledTimes(2);
  });

  it("never shows a stored prose naming a dog the digest does not name", async () => {
    proseOn();
    writeProse(f.handle, YESTERDAY, {
      text: "Dog C was busy.",
      provider: "local",
      model: "test-vlm",
      createdMs: NOW,
    });
    f.handle.sqlite
      .prepare(
        "INSERT INTO dogs (name, color, created_ms, updated_ms, archived_ms) VALUES (?, ?, 0, 0, 1)",
      )
      .run("Dog C", "#123456");
    f.prose.mockImplementation(answer("[DOG1] was busy."));
    const out = await digestAfterProse(YESTERDAY);
    expect(out.prose?.text).toBe("Dog A was busy.");
  });

  it("prunes prose past the keep window at the evening task", async () => {
    const old = addDays(TODAY, -DIGEST_PROSE_KEEP_DAYS - 1);
    writeProse(f.handle, old, { text: "Old.", provider: "local", model: "m", createdMs: 1 });
    writeProse(f.handle, YESTERDAY, { text: "New.", provider: "local", model: "m", createdMs: 1 });
    await f.service.evening();
    expect(
      f.handle.db
        .select()
        .from(digestProse)
        .all()
        .map((r) => r.day),
    ).toEqual([YESTERDAY]);
  });
});
