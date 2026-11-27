import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { probeCommand } from "../src/commands/probe.js";
import type { Context } from "../src/context.js";

// A fake ffprobe on PATH: no camera, no network.
const OK =
  '{"streams":[{"index":0,"codec_type":"video","codec_name":"h264","width":1,"height":1}]}';

describe("probe never clobbers the committed fixture with a bad run", () => {
  let dir: string;
  let oldPath: string | undefined;
  let written: { fixture: string[]; out: string[] };
  const ctx = (): Context =>
    ({
      targets: [
        {
          id: "cam",
          camera: { name: "Cam", rtsp: { main_path: "/a", sub_path: "/b" } },
          url: (k: string) => `rtsp://127.0.0.1:9/${k}`,
        },
      ],
      dryRun: false,
      scrub: { text: (s: string) => s, fixture: (v: unknown) => JSON.stringify(v) },
      log: () => {},
      warn: () => {},
      writeFixture: (n: string) => {
        written.fixture.push(n);
        return n;
      },
      writeOut: (n: string) => {
        written.out.push(n);
        return n;
      },
    }) as unknown as Context;

  function fakeFfprobe(script: string) {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const f = join(bin, "ffprobe");
    writeFileSync(f, `#!/bin/sh\n${script}\n`);
    chmodSync(f, 0o755);
    process.env["PATH"] = `${bin}:${oldPath ?? ""}`;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "probe-fx-"));
    oldPath = process.env["PATH"];
    written = { fixture: [], out: [] };
  });
  afterEach(() => {
    if (oldPath !== undefined) process.env["PATH"] = oldPath;
  });

  it("writes the fixture when every stream succeeds with a measurement", async () => {
    fakeFfprobe(
      `case "$*" in *packet=*) echo "stream_index=0|pts_time=0.0|dts_time=0.0|size=100|flags=K_";; *) echo '${OK}';; esac`,
    );
    const code = await probeCommand(ctx(), { durationS: 1, windowS: 1 }, "probe");
    expect(code).toBe(0);
    expect(written.fixture).toEqual(["cam.json"]);
  });

  it("leaves the fixture alone when ffprobe fails", async () => {
    fakeFfprobe("echo boom >&2; exit 1");
    const code = await probeCommand(ctx(), { durationS: 0, windowS: 1 }, "probe");
    expect(code).toBe(1);
    expect(written.fixture).toEqual([]);
    expect(written.out).toHaveLength(1);
  });

  it("leaves the fixture alone when only one stream fails", async () => {
    fakeFfprobe(`case "$*" in *sub*|*/b*) exit 1;; *) echo '${OK}';; esac`);
    const code = await probeCommand(ctx(), { durationS: 0, windowS: 1 }, "probe");
    expect(code).toBe(1);
    expect(written.fixture).toEqual([]);
  });

  it("leaves the fixture alone with --duration 0 (no bitrate measurement)", async () => {
    fakeFfprobe(`echo '${OK}'`);
    const code = await probeCommand(ctx(), { durationS: 0, windowS: 1 }, "probe");
    expect(code).toBe(0);
    expect(written.fixture).toEqual([]);
    expect(written.out).toHaveLength(1);
  });
});
