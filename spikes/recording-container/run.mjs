#!/usr/bin/env node
// Spike 0.4: which recording container keeps Tapo-like video + G.711 A-law audio?
// Usage: node run.mjs [--duration 120] [--segment 10] [--input rtsp://...] [--variants a,b,c,d,e] [--port 18554]
// With --input, the URL is recorded directly (e.g. rtsp://127.0.0.1:8554/<cam>_main) and no synthetic source runs.
// Spawns with argument arrays only (no shell). URLs are redacted before printing.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "out");
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--"))
      acc.push([a.slice(2), all[i + 1]?.startsWith("--") ? "true" : (all[i + 1] ?? "true")]);
    return acc;
  }, []),
);
const duration = Number(args.duration ?? 120);
const segment = Number(args.segment ?? 10);
const port = Number(args.port ?? 18554);
const input = args.input;
const redact = (s) => String(s).replace(/(\w+:\/\/)[^/@\s]+@/g, "$1***@");

const MF = "frag_keyframe+empty_moov+default_base_moof";
const VARIANTS = {
  a: {
    label: "fMP4 copy (pcm_alaw in mp4)",
    ext: "mp4",
    audio: ["-c:a", "copy"],
    mux: ["-segment_format", "mp4", "-segment_format_options", `movflags=${MF}`],
  },
  b: {
    label: "fMP4 video copy + AAC 64k",
    ext: "mp4",
    audio: ["-c:a", "aac", "-b:a", "64k", "-ar", "16000"],
    mux: ["-segment_format", "mp4", "-segment_format_options", `movflags=${MF}`],
  },
  c: {
    label: "MPEG-TS copy",
    ext: "ts",
    audio: ["-c:a", "copy"],
    mux: ["-segment_format", "mpegts"],
  },
  d: {
    label: "MKV copy",
    ext: "mkv",
    audio: ["-c:a", "copy"],
    mux: ["-segment_format", "matroska"],
  },
  e: {
    label: "MPEG-TS video copy + AAC 64k",
    ext: "ts",
    audio: ["-c:a", "aac", "-b:a", "64k", "-ar", "16000"],
    mux: ["-segment_format", "mpegts"],
  },
};
const wanted = (args.variants ?? "a,b,c,d,e").split(",");

mkdirSync(out, { recursive: true });
// Every run writes into its own out/<ts>/ directory, so a later run cannot replace the segments,
// player.html or JSON an earlier results table was read from. Only source.mkv is shared.
const ts = new Date().toISOString().replace(/[:.]/g, "-");
const runDir = join(out, ts);
mkdirSync(runDir, { recursive: true });
const run = (cmd, a) => spawnSync(cmd, a, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

// One synthetic source file, encoded once, so every variant sees identical packets.
const source = join(out, "source.mkv");
if (!input && !existsSync(source)) {
  console.log(
    `generating synthetic source (${duration + 10}s, 2880x1620@15 H.264 + pcm_alaw 8k mono)...`,
  );
  const r = run("ffmpeg", [
    "-hide_banner",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=2880x1620:rate=15",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=8000",
    "-t",
    String(duration + 10),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "30",
    "-bf",
    "0",
    "-b:v",
    "2M",
    "-c:a",
    "pcm_alaw",
    "-ac",
    "1",
    "-ar",
    "8000",
    source,
  ]);
  if (r.status !== 0) {
    console.error(redact(r.stderr.slice(-2000)));
    process.exit(1);
  }
}

const probe = (file) => {
  const r = run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_type,codec_name,sample_rate,channels,width,height,duration:stream_tags=DURATION:format=duration,size",
    "-of",
    "json",
    file,
  ]);
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
};

const results = [];
for (const key of wanted) {
  const v = VARIANTS[key];
  const dir = join(runDir, `variant-${key}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const url = input ?? `rtsp://127.0.0.1:${port}/cam`;
  console.log(`\n== variant ${key}: ${v.label}`);
  const rec = [
    "-l",
    "ffmpeg",
    "-hide_banner",
    "-loglevel",
    "warning",
    ...(input ? ["-rtsp_transport", "tcp"] : ["-rtsp_flags", "listen"]),
    "-i",
    url,
    "-t",
    String(duration),
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c:v",
    "copy",
    ...v.audio,
    "-f",
    "segment",
    "-segment_time",
    String(segment),
    "-reset_timestamps",
    "1",
    ...v.mux,
    join(dir, `seg-%03d.${v.ext}`),
  ];
  const t0 = Date.now();
  const recorder = spawn("/usr/bin/time", rec, {
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let rerr = "";
  recorder.stderr.on("data", (d) => {
    rerr += d;
  });
  let pusher;
  if (!input) {
    await new Promise((r) => setTimeout(r, 1500));
    pusher = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-re",
        "-i",
        source,
        "-t",
        String(duration + 5),
        "-c",
        "copy",
        "-rtsp_transport",
        "tcp",
        "-f",
        "rtsp",
        url,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    pusher.stderr.on("data", () => {});
  }
  const code = await new Promise((r) => recorder.on("close", r));
  pusher?.kill();
  const wall = (Date.now() - t0) / 1000;
  const tl = /([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/.exec(rerr);
  const user = Number(tl?.[2] ?? NaN);
  const sys = Number(tl?.[3] ?? NaN);
  const files = readdirSync(dir)
    .filter((f) => f.startsWith("seg-"))
    .sort();
  const tagDur = (st) => {
    const m = /^(\d+):(\d+):([\d.]+)$/.exec(st?.tags?.DURATION ?? "");
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : Number.NaN;
  };
  const segs = files.map((f) => {
    const p = probe(join(dir, f));
    const vs = p?.streams?.find((s) => s.codec_type === "video");
    const as = p?.streams?.find((s) => s.codec_type === "audio");
    return {
      f,
      size: statSync(join(dir, f)).size,
      vdur: Number(vs?.duration ?? tagDur(vs) ?? Number.NaN),
      adur: Number(as?.duration ?? tagDur(as)),
      fdur: Number(p?.format?.duration ?? NaN),
      acodec: as?.codec_name ?? null,
      vcodec: vs?.codec_name ?? null,
      arate: as?.sample_rate ?? null,
    };
  });
  // Concat back with -c copy into the same container.
  const list = join(dir, "list.txt");
  writeFileSync(list, files.map((f) => `file '${f}'`).join("\n"));
  const joined = join(dir, `joined.${v.ext}`);
  const cat = run("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    list,
    "-c",
    "copy",
    joined,
  ]);
  const jp = cat.status === 0 ? probe(joined) : null;
  const decode =
    cat.status === 0 ? run("ffmpeg", ["-v", "error", "-i", joined, "-f", "null", "-"]) : null;
  const full = segs.slice(0, -1); // last segment is a partial one
  const sum = (k) => segs.reduce((s, x) => s + (Number.isFinite(x[k]) ? x[k] : 0), 0);
  const total = segs.reduce((s, x) => s + x.size, 0);
  const driftMax = Math.max(
    0,
    ...segs.map((x) =>
      Number.isFinite(x.adur) && Number.isFinite(x.vdur) ? Math.abs(x.adur - x.vdur) : 0,
    ),
  );
  const res = {
    variant: key,
    label: v.label,
    recorderExit: code,
    wallSec: +wall.toFixed(1),
    segments: segs.length,
    hasAudio: segs.length > 0 && segs.every((s) => s.acodec),
    acodec: segs[0]?.acodec ?? null,
    arate: segs[0]?.arate ?? null,
    vcodec: segs[0]?.vcodec ?? null,
    sumVideoSec: +sum("vdur").toFixed(2),
    sumAudioSec: +sum("adur").toFixed(2),
    maxAVdriftSec: +driftMax.toFixed(3),
    fullSegDurRange: full.length
      ? [
          Math.min(...full.map((s) => s.fdur)).toFixed(2),
          Math.max(...full.map((s) => s.fdur)).toFixed(2),
        ]
      : null,
    cpuUserSys: +(user + sys).toFixed(2),
    cpuSecPerMediaMin: +((user + sys) / (duration / 60)).toFixed(3),
    sizeBytes: total,
    kbps: +((total * 8) / 1000 / duration).toFixed(0),
    concatOk: cat.status === 0,
    concatDurSec: jp ? Number(jp.format?.duration) : null,
    concatDecodeErrors: decode ? decode.stderr.trim().split("\n").filter(Boolean).length : null,
    concatAudio: jp?.streams?.some((s) => s.codec_type === "audio") ?? false,
    stderr: redact(
      rerr
        .split("\n")
        .filter(
          (l) =>
            l &&
            !/user|sys|maximum resident|page|swap|context|signals|messages|block|involuntary|voluntary|real|instructions|cycles|peak/i.test(
              l,
            ),
        )
        .join(" | ")
        .slice(0, 400),
    ),
    concatErr: redact(cat.stderr.slice(0, 300)),
  };
  results.push(res);
  console.log(JSON.stringify(res));
}
const ff = run("ffmpeg", ["-version"]).stdout.split("\n")[0];
writeFileSync(
  join(runDir, "recording-container.json"),
  JSON.stringify(
    {
      schema_version: 1,
      ffmpeg: ff,
      node: process.version,
      synthetic: !input,
      duration,
      segment,
      results,
    },
    null,
    2,
  ),
);

// Manual browser check page (relative links to the first segment and the joined file of every variant).
const rows = results
  .map((r) => {
    const ext = VARIANTS[r.variant].ext;
    return `<h3>${r.variant}: ${r.label}</h3><video controls preload="metadata" width="640" src="variant-${r.variant}/seg-000.${ext}"></video> <video controls preload="metadata" width="640" src="variant-${r.variant}/joined.${ext}"></video>`;
  })
  .join("\n");
writeFileSync(
  join(runDir, "player.html"),
  `<!doctype html><meta charset="utf-8"><title>Playback check</title><body style="font:14px sans-serif"><p>Serve with <code>python3 -m http.server -d out/${ts} 8000</code>, open in Safari, Chrome, Firefox. Left: first segment, right: concatenated. Check picture, sound, seeking.</p>${rows}`,
);
console.log(`\nwrote out/${ts}/recording-container.json and out/${ts}/player.html`);
