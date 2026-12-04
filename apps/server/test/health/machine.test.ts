import { describe, expect, it } from "vitest";
import { CameraHealthMachine, type MachineEvent } from "../../src/health/machine.js";

const S = 1000;
const TIMINGS = { offlineAfterMs: 60 * S, onlineAfterMs: 30 * S, notifyAfterMs: 120 * S };

/** Feed one observation every 5 s from `fromS` to `toS` (inclusive); collect the events. */
function run(machine: CameraHealthMachine, fromS: number, toS: number, healthy: boolean) {
  const events: (MachineEvent & { atS: number })[] = [];
  for (let t = fromS; t <= toS; t += 5) {
    for (const e of machine.observe(t * S, healthy)) events.push({ ...e, atS: t });
  }
  return events;
}

describe("CameraHealthMachine", () => {
  it("goes online on the first healthy observation", () => {
    const m = new CameraHealthMachine(TIMINGS, 0);
    expect(m.state).toBe("unknown");
    expect(run(m, 5, 5, true)).toEqual([
      { type: "state", state: "online", sinceMs: 5 * S, atS: 5 },
    ]);
  });

  it("goes offline after offline_after_s without video, alerts after notify_after_s more", () => {
    const m = new CameraHealthMachine(TIMINGS, 0);
    run(m, 0, 10, true);
    const events = run(m, 15, 300, false);
    expect(events).toEqual([
      // last healthy at 10 s; offline once 60 s passed without video, since the last video
      { type: "state", state: "offline", sinceMs: 10 * S, atS: 70 },
      // still down 120 s after going offline
      { type: "offline_alert", sinceMs: 10 * S, downMs: 180 * S, atS: 190 },
    ]);
    expect(m.state).toBe("offline");
    expect(m.sinceMs).toBe(10 * S);
  });

  it("comes back after online_after_s of uninterrupted video and reports the outage", () => {
    const m = new CameraHealthMachine(TIMINGS, 0);
    run(m, 0, 10, true);
    run(m, 15, 300, false);
    // a blip of video shorter than online_after_s changes nothing
    expect(run(m, 305, 320, true)).toEqual([]);
    expect(run(m, 325, 325, false)).toEqual([]);
    expect(run(m, 330, 400, true)).toEqual([
      { type: "state", state: "online", sinceMs: 330 * S, atS: 360 },
      { type: "recovered", offlineSinceMs: 10 * S, downMs: 320 * S, atS: 360 },
    ]);
  });

  it("suppresses alerts for outages shorter than notify_after_s", () => {
    const m = new CameraHealthMachine(TIMINGS, 0);
    run(m, 0, 10, true);
    const events = [...run(m, 15, 100, false), ...run(m, 105, 200, true)];
    expect(events.map((e) => [e.type, "state" in e ? e.state : null, e.atS])).toEqual([
      ["state", "offline", 70],
      ["state", "online", 135],
    ]);
    // the next outage alerts again (the flag was not left set)
    const later = run(m, 205, 500, false);
    expect(later.map((e) => e.type)).toEqual(["state", "offline_alert"]);
  });

  it("ignores gaps shorter than offline_after_s", () => {
    const m = new CameraHealthMachine(TIMINGS, 0);
    run(m, 0, 10, true);
    expect(run(m, 15, 65, false)).toEqual([]);
    expect(run(m, 70, 80, true)).toEqual([]);
    expect(m.state).toBe("online");
  });

  it("counts a camera that never delivers from the start", () => {
    const m = new CameraHealthMachine(TIMINGS, 1000 * S);
    expect(run(m, 1005, 1060, false)).toEqual([
      { type: "state", state: "offline", sinceMs: 1000 * S, atS: 1060 },
    ]);
  });

  it("reset returns to unknown and drops a pending recovery message", () => {
    const m = new CameraHealthMachine(TIMINGS, 0);
    run(m, 0, 10, true);
    run(m, 15, 300, false);
    expect(m.reset(301 * S)).toEqual([{ type: "state", state: "unknown", sinceMs: 301 * S }]);
    expect(m.reset(302 * S)).toEqual([]);
    expect(run(m, 305, 400, true).map((e) => e.type)).toEqual(["state"]);
    expect(m.state).toBe("online");
  });
});
