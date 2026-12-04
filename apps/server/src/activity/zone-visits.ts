// Pure zone visit builder. No DB access.
// Rows of a known dog merge into visits across short track breaks and gain a
// "from zone" when the dog came straight from another zone. Every other track
// (unknown, not ours, mixed, pending) keeps one visit per row.

export interface ZoneRow {
  trackId: number;
  zoneId: number;
  cameraId: string;
  enterMs: number;
  /** null while the track is still in the zone. */
  exitMs: number | null;
  /** Effective dog of the track, null when it is not a known dog. */
  dogId: number | null;
}

export interface Visit {
  zoneId: number;
  cameraId: string;
  dogId: number | null;
  firstTrackId: number;
  enterMs: number;
  /** null for an open visit. */
  exitMs: number | null;
  dwellMs: number;
  fromZoneId: number | null;
  /** Distinct rows merged into the visit. */
  tracks: number;
}

export interface VisitSettings {
  /** Same dog, same zone: rows merge when the gap is at most this. */
  visitGapMs: number;
  /** A visit counts as a transition when the previous exit is at most this far back. */
  transitionGapMs: number;
  /** Used for the dwell of open visits; without it they have dwell 0. */
  nowMs?: number | undefined;
}

export const DEFAULT_VISIT_SETTINGS: VisitSettings = {
  visitGapMs: 30_000,
  transitionGapMs: 120_000,
};

interface Work {
  zoneId: number;
  cameraId: string;
  dogId: number | null;
  firstTrackId: number;
  enterMs: number;
  maxExit: number; // covered up to here (open rows count up to `end`)
  open: boolean;
  covered: number;
  tracks: number;
}

export function buildVisits(
  rowsIn: readonly ZoneRow[],
  settings: Partial<VisitSettings> = {},
): Visit[] {
  const s: VisitSettings = { ...DEFAULT_VISIT_SETTINGS, ...settings };
  const endOf = (r: ZoneRow): number => Math.max(r.enterMs, r.exitMs ?? s.nowMs ?? r.enterMs);
  const rows = [...rowsIn].sort(
    (a, b) => a.enterMs - b.enterMs || a.zoneId - b.zoneId || a.trackId - b.trackId,
  );

  const visits: Visit[] = [];
  const byKey = new Map<string, Work[]>();
  for (const r of rows) {
    const end = endOf(r);
    if (r.dogId === null) {
      visits.push({
        zoneId: r.zoneId,
        cameraId: r.cameraId,
        dogId: null,
        firstTrackId: r.trackId,
        enterMs: r.enterMs,
        exitMs: r.exitMs === null ? null : Math.max(r.enterMs, r.exitMs),
        dwellMs: end - r.enterMs,
        fromZoneId: null,
        tracks: 1,
      });
      continue;
    }
    const key = `${r.dogId}:${r.zoneId}`;
    const list = byKey.get(key) ?? [];
    byKey.set(key, list);
    const cur = list[list.length - 1];
    if (cur && r.enterMs - cur.maxExit <= s.visitGapMs) {
      if (end > cur.maxExit) {
        cur.covered += end - Math.max(r.enterMs, cur.maxExit);
        cur.maxExit = end;
      }
      cur.open = cur.open || r.exitMs === null;
      cur.tracks += 1;
    } else {
      list.push({
        zoneId: r.zoneId,
        cameraId: r.cameraId,
        dogId: r.dogId,
        firstTrackId: r.trackId,
        enterMs: r.enterMs,
        maxExit: end,
        open: r.exitMs === null,
        covered: end - r.enterMs,
        tracks: 1,
      });
    }
  }

  // Dog visits, with transitions computed per dog.
  const byDog = new Map<number, Work[]>();
  for (const list of byKey.values()) {
    for (const w of list) {
      const d = byDog.get(w.dogId as number) ?? [];
      d.push(w);
      byDog.set(w.dogId as number, d);
    }
  }
  for (const list of byDog.values()) {
    for (const w of list) {
      let from: Work | null = null;
      for (const p of list) {
        if (p === w || p.open || p.maxExit > w.enterMs) continue;
        if (
          !from ||
          p.maxExit > from.maxExit ||
          (p.maxExit === from.maxExit && p.zoneId < from.zoneId)
        ) {
          from = p;
        }
      }
      const fromZoneId =
        from && from.zoneId !== w.zoneId && w.enterMs - from.maxExit <= s.transitionGapMs
          ? from.zoneId
          : null;
      visits.push({
        zoneId: w.zoneId,
        cameraId: w.cameraId,
        dogId: w.dogId,
        firstTrackId: w.firstTrackId,
        enterMs: w.enterMs,
        exitMs: w.open ? null : w.maxExit,
        dwellMs: w.covered,
        fromZoneId,
        tracks: w.tracks,
      });
    }
  }

  return visits.sort(
    (a, b) =>
      a.enterMs - b.enterMs ||
      a.zoneId - b.zoneId ||
      (a.dogId ?? -1) - (b.dogId ?? -1) ||
      a.firstTrackId - b.firstTrackId,
  );
}
