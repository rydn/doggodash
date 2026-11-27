// probe: ffprobe each stream (codec, profile, resolution, fps, audio), then measure the bitrate
// over a duration and write one fixture per camera. bitrate: the measurement only, into out/.

import type { StreamKind } from "@doggodash/shared";
import {
  BitrateAccumulator,
  type BitrateSummary,
  ffprobePacketsArgs,
  gibPerDay,
  parsePacketLine,
} from "../bitrate.js";
import {
  type Context,
  commandLine,
  hostInfo,
  SCHEMA_VERSION,
  type Target,
  timestamp,
} from "../context.js";
import { ffprobeStreamsArgs, type ProbeInfo, parseFfprobe } from "../ffprobe.js";
import { run, toolVersion } from "../proc.js";

const KINDS: StreamKind[] = ["main", "sub"];

export interface ProbeOptions {
  durationS: number;
  windowS: number;
  fixturesDir?: string | undefined;
}

async function probeStreams(ctx: Context, input: string): Promise<ProbeInfo> {
  const args = ffprobeStreamsArgs(input);
  const r = await run("ffprobe", args, { timeoutMs: 30_000, scrub: ctx.scrub.text });
  if (r.code !== 0) {
    const why = r.timedOut ? "timed out after 30 s" : `exited with ${r.code ?? r.signal}`;
    throw new Error(`ffprobe ${why}: ${ctx.scrub.text(r.stderr.trim()) || "(no stderr)"}`);
  }
  return parseFfprobe(r.stdout);
}

/** Read packets for durationS and summarise them. Fails if no packet arrived at all. */
async function measureBitrate(
  ctx: Context,
  label: string,
  input: string,
  durationS: number,
  windowS: number,
): Promise<BitrateSummary> {
  const acc = new BitrateAccumulator(windowS);
  const started = Date.now();
  let lastReport = started;
  const r = await run("ffprobe", ffprobePacketsArgs(input, durationS), {
    // -read_intervals stops ffprobe at the duration; the timeout is only a safety net.
    timeoutMs: (durationS + 30) * 1000,
    scrub: ctx.scrub.text,
    onStdoutLine: (line) => {
      const p = parsePacketLine(line);
      if (p) acc.add(p);
      const now = Date.now();
      if (now - lastReport >= 60_000) {
        lastReport = now;
        ctx.log(`  ${label}: ${Math.round((now - started) / 1000)} s, ${acc.packetCount} packets`);
      }
    },
  });
  if (acc.packetCount === 0) {
    throw new Error(
      `no packets read from ${label} (exit ${r.code ?? r.signal}): ` +
        (ctx.scrub.text(r.stderr.trim()) || "(no stderr)"),
    );
  }
  if (r.code !== 0 && !r.timedOut) {
    ctx.warn(`${label}: ffprobe exited with ${r.code ?? r.signal}: ${r.stderr.trim()}`);
  }
  return acc.summary();
}

function streamPath(target: Target, kind: StreamKind): string | null {
  if (!target.camera) return null;
  return kind === "main" ? target.camera.rtsp.main_path : target.camera.rtsp.sub_path;
}

function describe(info: ProbeInfo): string {
  const v = info.video
    .map((s) => `${s.codec} ${s.profile ?? "?"} ${s.width}x${s.height} @${s.fps ?? "?"} fps`)
    .join(", ");
  const a = info.audio
    .map((s) => `${s.codec} ${s.sample_rate ?? "?"} Hz ${s.channels ?? "?"} ch`)
    .join(", ");
  return `${v || "no video"}; ${a || "no audio"}`;
}

function describeBitrate(b: BitrateSummary): string {
  return b.streams
    .map(
      (s) =>
        `#${s.stream} avg ${s.avg_kbps ?? "?"} kbps (peak ${s.peak_kbps ?? "?"}, min ` +
        `${s.min_kbps ?? "?"}) ${s.packet_rate ?? "?"} pkt/s GOP ${s.avg_keyframe_interval_s ?? "?"} s`,
    )
    .join("; ");
}

export async function probeCommand(ctx: Context, opts: ProbeOptions, mode: "probe" | "bitrate") {
  const inputs = ctx.targets.flatMap((t) =>
    t.camera ? KINDS.map((k) => ({ t, k })) : [{ t, k: "main" as StreamKind }],
  );
  if (ctx.dryRun) {
    for (const { t, k } of inputs) {
      if (mode === "probe") ctx.log(commandLine("ffprobe", ffprobeStreamsArgs(t.url(k))));
      if (opts.durationS > 0) {
        ctx.log(commandLine("ffprobe", ffprobePacketsArgs(t.url(k), opts.durationS)));
      }
    }
    return 0;
  }

  const host = hostInfo({ ffprobe: await toolVersion("ffprobe") });
  let failures = 0;
  for (const target of ctx.targets) {
    const kinds = target.camera ? KINDS : (["main"] as StreamKind[]);
    const streams: Record<string, unknown> = {};
    const failuresBefore = failures;

    if (mode === "probe") {
      for (const kind of kinds) {
        const label = `${target.id}/${kind}`;
        try {
          const info = await probeStreams(ctx, target.url(kind));
          ctx.log(`${label}: ${describe(info)}`);
          streams[kind] = { path: streamPath(target, kind), probe: info };
        } catch (err) {
          failures += 1;
          ctx.warn(`${label}: ${(err as Error).message}`);
          streams[kind] = { path: streamPath(target, kind), error: (err as Error).message };
        }
      }
    }

    if (opts.durationS > 0) {
      ctx.log(
        `${target.id}: measuring bitrate of ${kinds.join(" + ")} for ${opts.durationS} s ` +
          `(${kinds.length} concurrent RTSP session${kinds.length > 1 ? "s" : ""})`,
      );
      // Main and sub together: halves the wall time and is how go2rtc will consume them.
      const results = await Promise.allSettled(
        kinds.map((kind) =>
          measureBitrate(
            ctx,
            `${target.id}/${kind}`,
            target.url(kind),
            opts.durationS,
            opts.windowS,
          ),
        ),
      );
      kinds.forEach((kind, i) => {
        const r = results[i];
        const entry = (streams[kind] ?? { path: streamPath(target, kind) }) as Record<
          string,
          unknown
        >;
        if (r?.status === "fulfilled") {
          const total = r.value.total_avg_kbps;
          entry["bitrate"] = {
            duration_s: opts.durationS,
            ...r.value,
            gib_per_day: total === null ? null : gibPerDay(total),
          };
          ctx.log(
            `${target.id}/${kind}: ${describeBitrate(r.value)}; total ${total ?? "?"} kbps` +
              (total === null ? "" : ` = ${gibPerDay(total)} GiB/day`),
          );
        } else {
          failures += 1;
          const message = ctx.scrub.text((r?.reason as Error | undefined)?.message ?? "failed");
          entry["bitrate"] = { duration_s: opts.durationS, error: message };
          ctx.warn(`${target.id}/${kind}: ${message}`);
        }
        streams[kind] = entry;
      });
    }

    const doc = {
      schema_version: SCHEMA_VERSION,
      kind: mode,
      camera: target.id,
      name: target.camera?.name ?? null,
      measured_at: new Date().toISOString(),
      transport: "rtsp/tcp",
      host,
      streams,
    };
    // The fixture is committed, measured data: only a complete run (every stream probed and its
    // bitrate measured) may replace it. Anything less goes to out/ and the fixture stays.
    const complete = failures === failuresBefore && opts.durationS > 0;
    const toFixture = mode === "probe" && target.camera && complete;
    const file = toFixture
      ? ctx.writeFixture(`${target.id}.json`, doc, opts.fixturesDir)
      : ctx.writeOut(`${timestamp()}-${mode}-${target.id}.json`, doc);
    ctx.log(`${target.id}: wrote ${file}`);
    if (mode === "probe" && target.camera && !toFixture) {
      ctx.warn(
        `${target.id}: ${failures === failuresBefore ? "no bitrate measurement (--duration 0)" : "a stream failed"}; ` +
          "the committed fixture was left untouched",
      );
    }
  }
  return failures === 0 ? 0 : 1;
}
