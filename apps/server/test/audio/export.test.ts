import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exportJobIdSchema } from "@doggodash/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AudioExporter,
  csvSafe,
  exportStamp,
  HeldOutSpanError,
  newExportJobId,
  wavHeader,
} from "../../src/audio/export.js";
import { type AudioApp, audioApp, insertEpisode, insertToneSegment, T0 } from "./fixtures.js";

describe("audio export", () => {
  let t: AudioApp;
  beforeEach(async () => {
    t = await audioApp();
  });
  afterEach(async () => {
    await t.close();
  });

  it("writes a PCM WAV header and a UTC stamp", () => {
    const h = wavHeader(16_000, 16_000);
    expect(h.toString("ascii", 0, 4)).toBe("RIFF");
    expect(h.readUInt32LE(24)).toBe(16_000);
    expect(h.readUInt32LE(40)).toBe(32_000);
    expect(exportStamp(Date.UTC(2026, 11, 4, 1, 2, 3, 400))).toBe("20261204T010203Z");
    expect(csvSafe('a,"b"')).toBe('"a,""b"""');
  });

  it("exports labelled clips and negatives with an alias and no camera ids", async () => {
    insertToneSegment(t.services, T0, 60);
    const ep = insertEpisode(t.services.db.db, { startMs: T0 + 10_000, endMs: T0 + 13_000 });
    const span = (
      await t.send("POST", "/api/audio/label-spans", {
        cameraId: "fake-1",
        startMs: T0,
        endMs: T0 + 60_000,
      })
    ).json();
    await t.send("POST", "/api/audio/labels", {
      cameraId: "fake-1",
      episodeId: ep,
      startMs: T0 + 10_000,
      endMs: T0 + 13_000,
      label: "bark",
      barkCount: 3,
    });
    await t.send("PATCH", `/api/audio/label-spans/${span.id}`, { complete: true });

    const start = await t.send("POST", "/api/audio/export", { spanIds: [span.id] });
    expect(start.statusCode).toBe(202);
    const { jobId } = start.json();
    // One at a time while it runs.
    let job = (await t.get(`/api/audio/export/${jobId}`)).json();
    for (let i = 0; i < 200 && job.state !== "done" && job.state !== "failed"; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      job = (await t.get(`/api/audio/export/${jobId}`)).json();
    }
    expect(job.state).toBe("done");
    expect(job.path).toMatch(/^exports\/audio-dataset-\d{8}T\d{6}Z$/);
    expect(job.clips).toBe(2);
    const dir = join(t.services.paths.dataDir, job.path);
    const csv = readFileSync(join(dir, "labels.csv"), "utf8").trim().split("\n");
    expect(csv[0]).toBe("file,cameraAlias,label,startMs,endMs,barkCount,episodeUuid");
    expect(csv).toHaveLength(3);
    expect(csv[1]).toMatch(/^clips\/cam-1-l\d+-bark\.wav,cam-1,bark,\d+,\d+,3,ep-\d+$/);
    expect(csv[2]).toMatch(/^clips\/cam-1-n1\.wav,cam-1,background,/);
    expect(csv.join("\n")).not.toContain("fake-1");
    const files = readdirSync(join(dir, "clips"));
    expect(files).toHaveLength(2);
    const wav = readFileSync(join(dir, "clips", files.find((f) => f.includes("bark")) as string));
    // 3 s + 2 x 1 s of 16 kHz mono s16, plus the 44-byte header.
    expect(wav.length).toBe(44 + 5 * 16_000 * 2);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    const audit = t.services.db.sqlite
      .prepare("select action from audit_log where action = 'audio.export'")
      .all();
    expect(audit).toHaveLength(1);
  });

  it("refuses a second export while one runs", async () => {
    mkdirSync(t.services.paths.exportsDir, { recursive: true });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const exporter = new AudioExporter({
      db: t.services.db.db,
      exportsDir: t.services.paths.exportsDir,
      dataDir: t.services.paths.dataDir,
      recordingsDir: t.services.config.recordings.dir,
      ffmpeg: "ffmpeg",
      log: t.services.log,
      now: () => T0,
      run: async () => gate,
    });
    insertToneSegment(t.services, T0, 5);
    const span = {
      id: 1,
      cameraId: "fake-1",
      startMs: T0,
      endMs: T0 + 5000,
      complete: true,
      heldOut: false,
    };
    exporter.start([span]);
    expect(() => exporter.start([span])).toThrow(/already running/);
    release();
    await exporter.idle();
  });

  it("makes job ids that always match the response schema", () => {
    // base64url ids contained "_" in ~17% of exports, which the schema refused (400).
    for (let i = 0; i < 2000; i += 1) {
      const id = newExportJobId();
      expect(exportJobIdSchema.safeParse(id).success, id).toBe(true);
    }
  });

  it("refuses held-out spans with 400 held_out_span and starts no job", async () => {
    const make = async (startMs: number, heldOut: boolean) =>
      (
        await t.send("POST", "/api/audio/label-spans", {
          cameraId: "fake-1",
          startMs,
          endMs: startMs + 60_000,
          heldOut,
        })
      ).json();
    const train = await make(T0, false);
    const held = await make(T0 + 60_000, true);
    expect(held.heldOut).toBe(true);
    const res = await t.send("POST", "/api/audio/export", { spanIds: [train.id, held.id] });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("held_out_span");
    expect(res.json().error.message).toContain(String(held.id));
    const audit = t.services.db.sqlite
      .prepare("select action from audit_log where action = 'audio.export'")
      .all();
    expect(audit).toHaveLength(0);
    // No job is running: the training span alone still exports.
    const ok = await t.send("POST", "/api/audio/export", { spanIds: [train.id] });
    expect(ok.statusCode).toBe(202);
  });

  it("the exporter itself refuses held-out spans", () => {
    const exporter = new AudioExporter({
      db: t.services.db.db,
      exportsDir: t.services.paths.exportsDir,
      dataDir: t.services.paths.dataDir,
      recordingsDir: t.services.config.recordings.dir,
      ffmpeg: "ffmpeg",
      log: t.services.log,
      now: () => T0,
      run: async () => {},
    });
    const span = { id: 7, cameraId: "fake-1", startMs: T0, endMs: T0 + 5000, complete: true };
    expect(() => exporter.start([{ ...span, heldOut: true }])).toThrow(HeldOutSpanError);
  });

  it("keeps negatives clear of an episode that starts before the span", async () => {
    mkdirSync(t.services.paths.exportsDir, { recursive: true });
    insertToneSegment(t.services, T0 - 5000, 20);
    // A bout from 2 s before the span to 6 s into it; a bark label at 8-9 s makes one positive.
    insertEpisode(t.services.db.db, { startMs: T0 - 2000, endMs: T0 + 6000 });
    await t.send("POST", "/api/audio/labels", {
      cameraId: "fake-1",
      startMs: T0 + 8000,
      endMs: T0 + 9000,
      label: "bark",
      barkCount: 1,
    });
    const exporter = new AudioExporter({
      db: t.services.db.db,
      exportsDir: t.services.paths.exportsDir,
      dataDir: t.services.paths.dataDir,
      recordingsDir: t.services.config.recordings.dir,
      ffmpeg: "ffmpeg",
      log: t.services.log,
      now: () => T0,
    });
    const span = {
      id: 3,
      cameraId: "fake-1",
      startMs: T0,
      endMs: T0 + 10_000,
      complete: true,
      heldOut: false,
    };
    const jobId = exporter.start([span]);
    await exporter.idle();
    const job = exporter.get(jobId);
    expect(job?.state).toBe("done");
    const csv = readFileSync(join(t.services.paths.dataDir, job?.path ?? "", "labels.csv"), "utf8")
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => line.split(","));
    expect(csv.filter((r) => r[2] === "bark")).toHaveLength(1);
    // Any background window must stay a pad away from the bout (it ends at T0 + 6 s): with the
    // bark at 8-9 s there is no room left, so there are none.
    const background = csv.filter((r) => r[2] === "background");
    for (const r of background) expect(Number(r[3])).toBeGreaterThanOrEqual(T0 + 7000);
    expect(background).toHaveLength(0);
  });
});
