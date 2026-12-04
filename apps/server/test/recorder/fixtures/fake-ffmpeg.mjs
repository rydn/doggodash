// Stand-in for ffmpeg in the recorder unit tests (no binaries, fast). It takes the recorder's
// ffmpeg arguments, reads its behaviour from "<input>.json" ({mode: ok|fail|freeze|lost, segmentMs})
// where <input> is the -i value, and writes fake segments named like ffmpeg's strftime pattern,
// printing one csv line per closed segment like `-segment_list pipe:1 -segment_list_type csv`.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const args = process.argv.slice(2);
const input = args[args.indexOf("-i") + 1];
const pattern = args[args.length - 1];
let control = { mode: "ok", segmentMs: 1200 };
try {
  control = { ...control, ...JSON.parse(readFileSync(`${input}.json`, "utf8")) };
} catch {
  // defaults
}

if (control.mode === "fail") {
  process.stderr.write("Server returned 5XX Server Error reply\n");
  setTimeout(() => process.exit(1), 50);
} else {
  const pad = (n) => String(n).padStart(2, "0");
  const name = (d) =>
    pattern
      .replace("%Y", String(d.getUTCFullYear()))
      .replace("%m", pad(d.getUTCMonth() + 1))
      .replace("%d", pad(d.getUTCDate()))
      .replace("%H", pad(d.getUTCHours()))
      .replace("%M", pad(d.getUTCMinutes()))
      .replace("%S", pad(d.getUTCSeconds()));
  const t0 = Date.now();
  let current = null;
  const open = () => {
    current = { path: name(new Date()), startS: (Date.now() - t0) / 1000 };
    writeFileSync(current.path, Buffer.alloc(8192, 1));
  };
  const close = () => {
    if (!current) return;
    const endS = (Date.now() - t0) / 1000;
    process.stdout.write(`${basename(current.path)},${current.startS},${endS}\n`);
    current = null;
  };
  open();
  // "lost": go2rtc's upstream dropped; ffmpeg times out reading but stays alive and keeps writing
  // (the resumed session), so only stderr tells.
  if (control.mode === "lost") {
    setTimeout(
      () => process.stderr.write("[rtsp @ 0x7f8] Failed reading RTSP data: Operation timed out\n"),
      200,
    );
  }
  const grow = setInterval(() => {
    if ((control.mode === "ok" || control.mode === "lost") && current)
      appendFileSync(current.path, Buffer.alloc(1024, 2));
  }, 100);
  const rotate = setInterval(() => {
    if (control.mode !== "ok") return;
    close();
    open();
  }, control.segmentMs);
  process.on("SIGTERM", () => {
    clearInterval(grow);
    clearInterval(rotate);
    if (control.mode === "ok") close();
    process.exit(0);
  });
}
