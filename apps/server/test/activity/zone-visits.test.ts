import { describe, expect, it } from "vitest";
import { buildVisits, type ZoneRow } from "../../src/activity/zone-visits.js";

const T0 = 1_764_000_000_000;
const s = (n: number) => T0 + n * 1000;

function row(
  trackId: number,
  zoneId: number,
  enter: number,
  exit: number | null,
  dogId: number | null = 1,
): ZoneRow {
  return {
    trackId,
    zoneId,
    cameraId: "cam-1",
    enterMs: s(enter),
    exitMs: exit === null ? null : s(exit),
    dogId,
  };
}

describe("buildVisits", () => {
  it("returns nothing for no rows", () => {
    expect(buildVisits([])).toEqual([]);
  });

  it("makes one visit for a single row", () => {
    expect(buildVisits([row(1, 10, 0, 20)])).toEqual([
      {
        zoneId: 10,
        cameraId: "cam-1",
        dogId: 1,
        firstTrackId: 1,
        enterMs: s(0),
        exitMs: s(20),
        dwellMs: 20_000,
        fromZoneId: null,
        tracks: 1,
      },
    ]);
  });

  it("merges the same dog and zone across a 10 s track break, not across 60 s", () => {
    const merged = buildVisits([row(1, 10, 0, 20), row(2, 10, 30, 50)]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      enterMs: s(0),
      exitMs: s(50),
      dwellMs: 40_000, // the 10 s break is not counted
      tracks: 2,
      firstTrackId: 1,
    });
    const apart = buildVisits([row(1, 10, 0, 20), row(2, 10, 80, 100)]);
    expect(apart).toHaveLength(2);
    expect(apart.map((v) => v.dwellMs)).toEqual([20_000, 20_000]);
    expect(buildVisits([row(1, 10, 0, 20), row(2, 10, 50, 60)])).toHaveLength(1); // gap exactly 30 s
  });

  it("counts overlapping rows once (union of covered time)", () => {
    const v = buildVisits([row(1, 10, 0, 30), row(2, 10, 10, 20), row(3, 10, 25, 40)]);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ dwellMs: 40_000, exitMs: s(40), tracks: 3 });
  });

  it("does not merge different dogs or different zones", () => {
    const v = buildVisits([row(1, 10, 0, 20, 1), row(2, 10, 5, 25, 2), row(3, 11, 0, 20, 1)]);
    expect(v).toHaveLength(3);
  });

  it("sets a transition when the dog came from another zone within 2 min", () => {
    const v = buildVisits([row(1, 10, 0, 20), row(2, 11, 40, 60), row(3, 12, 200, 220)]);
    expect(v.map((x) => [x.zoneId, x.fromZoneId])).toEqual([
      [10, null],
      [11, 10],
      [12, null], // 140 s after leaving zone 11
    ]);
    const edge = buildVisits([row(1, 10, 0, 20), row(2, 11, 140, 160)]);
    expect(edge[1]?.fromZoneId).toBe(10); // exactly 120 s
  });

  it("transitions only come from the dog's own previous visit and not the same zone", () => {
    const v = buildVisits([row(1, 10, 0, 20, 1), row(2, 11, 40, 60, 2)]);
    expect(v.map((x) => x.fromZoneId)).toEqual([null, null]);
    // Same zone, gap beyond the merge window: two visits, no transition to itself.
    const again = buildVisits([row(1, 10, 0, 20), row(2, 10, 60, 80)]);
    expect(again.map((x) => x.fromZoneId)).toEqual([null, null]);
  });

  it("chains A -> B -> A transitions", () => {
    const v = buildVisits([row(1, 10, 0, 10), row(2, 11, 20, 30), row(3, 10, 50, 60)]);
    expect(v.map((x) => x.fromZoneId)).toEqual([null, 10, 11]);
  });

  it("does not treat overlapping zones as a transition", () => {
    const v = buildVisits([row(1, 10, 0, 40), row(2, 11, 10, 30)]);
    expect(v.map((x) => x.fromZoneId)).toEqual([null, null]);
  });

  it("never merges or transitions rows without a known dog", () => {
    const rows = [row(1, 10, 0, 20, null), row(2, 10, 25, 40, null), row(3, 11, 45, 50, null)];
    const v = buildVisits(rows);
    expect(v).toHaveLength(3);
    expect(v.every((x) => x.dogId === null && x.fromZoneId === null && x.tracks === 1)).toBe(true);
    expect(v.map((x) => x.dwellMs)).toEqual([20_000, 15_000, 5000]);
  });

  it("keeps open rows open and uses nowMs for their dwell", () => {
    const open = buildVisits([row(1, 10, 0, null)]);
    expect(open[0]).toMatchObject({ exitMs: null, dwellMs: 0 });
    const now = buildVisits([row(1, 10, 0, null)], { nowMs: s(15) });
    expect(now[0]).toMatchObject({ exitMs: null, dwellMs: 15_000 });
    const merged = buildVisits([row(1, 10, 0, 10), row(2, 10, 20, null)], { nowMs: s(35) });
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ exitMs: null, dwellMs: 25_000, tracks: 2 });
    const anon = buildVisits([row(1, 10, 0, null, null)], { nowMs: s(7) });
    expect(anon[0]).toMatchObject({ exitMs: null, dwellMs: 7000 });
  });

  it("an open visit is not a source of transitions", () => {
    const v = buildVisits([row(1, 10, 0, null), row(2, 11, 30, 40)]);
    expect(v[1]?.fromZoneId).toBeNull();
  });

  it("clamps an exit before the enter and sorts by enter time", () => {
    const v = buildVisits([row(2, 11, 50, 40), row(1, 10, 0, 10)]);
    expect(v.map((x) => x.zoneId)).toEqual([10, 11]);
    expect(v[1]).toMatchObject({ dwellMs: 0, exitMs: s(50) });
  });

  it("honours custom gaps", () => {
    const rows = [row(1, 10, 0, 10), row(2, 10, 20, 30)];
    expect(buildVisits(rows, { visitGapMs: 5000 })).toHaveLength(2);
    const trans = [row(1, 10, 0, 10), row(2, 11, 20, 30)];
    expect(buildVisits(trans, { transitionGapMs: 5000 })[1]?.fromZoneId).toBeNull();
  });
});
