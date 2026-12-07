// Digest builder (docs/summaries-design.md 3.3): dog numbers from the rollup, camera facts and
// notable captions from the window summaries, held-out blindness throughout, barks never hidden,
// and the route answer (prose null by default).
import { DOG_KEY_HIDDEN, DOG_KEY_UNKNOWN } from "@doggodash/db";
import { digestSchema } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildDigest } from "../../src/digest/build.js";
import { digestBody } from "../../src/digest/index.js";
import { proseInput, withPlaceholders } from "../../src/digest/prose.js";
import { dayBounds } from "../../src/stats/time.js";
import {
  audioLabelSpan,
  bark,
  behaviourSegment,
  caption,
  heldOutIdentitySpan,
  identifiedTrack,
  insertTrack,
  segment,
} from "../summaries/fixture.js";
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

describe("digest build", () => {
  let f: DigestFixture;

  beforeEach(() => {
    f = openDigestFixture(NOW);
  });
  afterEach(() => f.cleanup());

  const build = (day: string) =>
    buildDigest(f.handle, { settings: f.settings, nowMs: f.now, timezone: TZ }, day);

  it("builds a closed day from the rollup and the window summaries", async () => {
    putHousehold(f.handle, YESTERDAY, {
      barkEpisodes: 2,
      barkMs: 30_000,
      longestBoutMs: 20_000,
      longestBoutStartMs: Y0 + 9 * HOUR,
      longestBoutCameraId: "fake-1",
      personMs: 5 * MIN,
    });
    putDay(f.handle, YESTERDAY, f.dogA, {
      visibleMs: 2 * HOUR,
      activeMs: 50 * MIN,
      restingMs: HOUR,
      barkEpisodes: 2,
    });
    for (let i = 0; i < 3; i++) segment(f, Y0 + 8 * HOUR + i * MIN, { motion: 30_000 });
    const track = insertTrack(f.handle.db, { startMs: Y0 + 8 * HOUR, endMs: Y0 + 8 * HOUR + MIN });
    behaviourSegment(f, track.id, Y0 + 8 * HOUR, Y0 + 8 * HOUR + 30_000, "eating");
    caption(f, "track", track.id, Y0 + 8 * HOUR, { text: "A dog eats from a bowl." });

    const { digest, text } = await build(YESTERDAY);
    expect(digestSchema.parse(digest)).toEqual(digest);
    expect(digest.partial).toBe(false);
    expect(digest.prose).toBeNull();
    expect(digest.headline).toBe(
      "Yesterday: 1 dog seen, 50 min active, 2 bark episodes (longest 20 s at 09:00).",
    );
    expect(digest.dogs.map((d) => [d.dogKey, d.line])).toEqual([
      [f.dogA, "Dog A: active 50 min, rested 1 h, barked twice."],
      [f.dogB, "Dog B: not seen."],
    ]);
    expect(digest.cameras.map((c) => c.line)).toEqual([
      "fake-1: 3 min recorded, 2 min with movement, 1 min with a dog.",
      "fake-2: nothing recorded.",
    ]);
    expect(digest.captions.map((c) => c.text)).toEqual(["A dog eats from a bowl."]);
    expect(text.lines).toContain("People were seen for 5 min.");
    expect(digest.household.barkEpisodes).toBe(2);
  });

  it("attaches behaviours of unknown dogs to the unknown card only", async () => {
    putHousehold(f.handle, YESTERDAY);
    putDay(f.handle, YESTERDAY, DOG_KEY_UNKNOWN, { visibleMs: MIN });
    const track = insertTrack(f.handle.db, { startMs: Y0 + HOUR, endMs: Y0 + HOUR + MIN });
    behaviourSegment(f, track.id, Y0 + HOUR, Y0 + HOUR + 20_000, "digging");
    const { digest } = await build(YESTERDAY);
    const unknown = digest.dogs.find((d) => d.dogKey === DOG_KEY_UNKNOWN);
    expect(unknown?.behaviours).toEqual([{ kind: "digging", count: 1, totalMs: 20_000 }]);
    expect(unknown?.line).toBe("An unidentified dog: dug once.");
    expect(digest.dogs.filter((d) => d.dogKey > 0).every((d) => d.behaviours.length === 0)).toBe(
      true,
    );
  });

  it("keeps held-out sightings and captions blind but counts every bark", async () => {
    putHousehold(f.handle, YESTERDAY, { barkEpisodes: 1, barkMs: 10_000 });
    putDay(f.handle, YESTERDAY, DOG_KEY_HIDDEN, { visibleMs: 2 * MIN, activeMs: MIN });
    heldOutIdentitySpan(f, Y0 + 10 * HOUR, Y0 + 11 * HOUR);
    audioLabelSpan(f, Y0 + 12 * HOUR, Y0 + 13 * HOUR, { heldOut: true });
    const hidden = insertTrack(f.handle.db, {
      startMs: Y0 + 10 * HOUR + MIN,
      endMs: Y0 + 10 * HOUR + 3 * MIN,
    });
    caption(f, "track", hidden.id, Y0 + 10 * HOUR + MIN, { text: "Hidden caption text." });
    const heldBark = bark(f, Y0 + 12 * HOUR + MIN, { durationMs: 10_000 });
    caption(f, "bark", heldBark, Y0 + 12 * HOUR + MIN, { text: "Held-out bark caption." });

    const out = await f.service.digest(YESTERDAY);
    expect(digestSchema.parse(out)).toEqual(out);
    const json = JSON.stringify(out);
    expect(json).not.toContain("Hidden caption");
    expect(json).not.toContain("Held-out bark");
    expect(out.captions).toEqual([]);
    // The held-out bark is still counted.
    expect(out.household.barkEpisodes).toBe(1);
    expect(out.headline).toContain("1 bark episode");
    // The hidden card never names a dog; no line does either for its time.
    expect(out.dogs.find((d) => d.dogKey === DOG_KEY_HIDDEN)?.line).toBe(
      "Some sightings are hidden during a blind review.",
    );
    expect(out.lines).toContain("Some sightings are hidden during a blind review.");
  });

  it("never names the dog of a behaviour whose track started in held-out time", async () => {
    // Rollups built after the span (not a stale held-out day): the Dog A card shows.
    const builtMs = Y0 + 20 * HOUR;
    putHousehold(f.handle, YESTERDAY, { builtMs });
    putDay(f.handle, YESTERDAY, f.dogA, { visibleMs: HOUR, activeMs: 20 * MIN, builtMs });
    putDay(f.handle, YESTERDAY, DOG_KEY_UNKNOWN, { visibleMs: MIN, builtMs });
    putDay(f.handle, YESTERDAY, DOG_KEY_HIDDEN, { visibleMs: 30 * MIN, builtMs });
    segment(f, Y0 + 8 * HOUR);
    heldOutIdentitySpan(f, Y0 + 10 * HOUR, Y0 + 10 * HOUR + 15 * MIN);
    // Dog A by the matcher, starting inside the span; the eating segment (stored with
    // dog_id = Dog A) lies after the span.
    const hidden = identifiedTrack(f, f.dogA, Y0 + 10 * HOUR + 10 * MIN, Y0 + 10 * HOUR + 40 * MIN);
    behaviourSegment(
      f,
      hidden,
      Y0 + 10 * HOUR + 20 * MIN,
      Y0 + 10 * HOUR + 25 * MIN,
      "eating",
      "fake-1",
      f.dogA,
    );

    const built = await build(YESTERDAY);
    const { digest, text } = built;
    expect(digestSchema.parse(digest)).toEqual(digest);
    for (const d of digest.dogs) expect(d.behaviours).toEqual([]);
    expect(digest.dogs.find((d) => d.dogKey === f.dogA)?.line).toBe("Dog A: active 20 min.");
    expect(digest.dogs.find((d) => d.dogKey === DOG_KEY_UNKNOWN)?.line).toBe(
      "An unidentified dog: seen for 1 min.",
    );
    // No digest line, notification body or prose input tells of the hidden track's eating.
    const said = [
      ...digest.lines,
      ...text.dogLines,
      digestBody(digest),
      proseInput(withPlaceholders(built).facts),
    ];
    for (const line of said) expect(line).not.toMatch(/\bate\b|eating/i);
  });

  it("picks at most 2 notable captions per camera, barks first, then by start", async () => {
    putHousehold(f.handle, YESTERDAY);
    for (const cameraId of ["fake-1", "fake-2"]) {
      for (let i = 0; i < 3; i++) {
        const t = insertTrack(f.handle.db, { cameraId, startMs: Y0 + i * HOUR });
        caption(f, "track", t.id, Y0 + i * HOUR, { cameraId, text: `${cameraId} track ${i}` });
      }
    }
    const b = bark(f, Y0 + 5 * HOUR, { cameraId: "fake-2" });
    caption(f, "bark", b, Y0 + 5 * HOUR, { cameraId: "fake-2", text: "fake-2 bark" });
    const { digest } = await build(YESTERDAY);
    expect(digest.captions.map((c) => c.text)).toEqual([
      "fake-2 bark",
      "fake-1 track 0",
      "fake-2 track 0",
      "fake-1 track 1",
    ]);
  });

  it("serves today as partial over the route with prose off", async () => {
    putHousehold(f.handle, TODAY);
    const out = await f.service.digest();
    expect(out.day).toBe(TODAY);
    expect(out.partial).toBe(true);
    expect(out.headline.startsWith("So far today:")).toBe(true);
    expect(out.prose).toBeNull();
    expect(f.prose).not.toHaveBeenCalled();
  });
});
