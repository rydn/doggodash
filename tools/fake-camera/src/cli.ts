// `pnpm fake-camera [--light] [--scene dog-walk] [--max-sessions N] [--go2rtc PATH] [--ffmpeg PATH] [--verbose]`

import { parseArgs } from "node:util";
import { type FakeCameraOptions, startFakeCamera } from "./fake-camera.js";
import { ensureDogPhoto } from "./fixtures.js";

const USAGE = `Usage: pnpm fake-camera [options]

Starts two synthetic cameras (fake-1, fake-2) on 127.0.0.1 for development and tests.
They never touch a real camera.

Options:
  --light             1280x720 main streams instead of 2880x1620 (less CPU)
  --scene dog-walk    a public-domain dog photo walks across fake-1 (fetched once into
                      .dev-data/fixtures/dog.jpg, sha256-pinned); default: test picture only
  --max-sessions N    refuse a camera's RTSP session beyond N concurrent ones (default 0 = off;
                      the Tapo C530WS allows about 2)
  --go2rtc PATH       go2rtc binary (default $FAKE_CAMERA_GO2RTC or .dev-data/bin/go2rtc)
  --ffmpeg PATH       ffmpeg binary (default $FAKE_CAMERA_FFMPEG, Homebrew's, or PATH)
  --verbose           go2rtc debug logging
  -h, --help          this text`;

export async function main(argv: string[]): Promise<number> {
  let values: ReturnType<typeof parse>["values"];
  function parse(args: string[]) {
    return parseArgs({
      args,
      options: {
        light: { type: "boolean", default: false },
        scene: { type: "string" },
        "max-sessions": { type: "string" },
        go2rtc: { type: "string" },
        ffmpeg: { type: "string" },
        verbose: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    });
  }
  try {
    values = parse(argv).values;
  } catch (err) {
    console.error(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const maxSessions = Number(values["max-sessions"] ?? 0);
  if (!Number.isInteger(maxSessions) || maxSessions < 0) {
    console.error("--max-sessions must be a whole number >= 0");
    return 2;
  }
  if (values.scene !== undefined && values.scene !== "dog-walk") {
    console.error(`unknown --scene ${values.scene} (known: dog-walk)`);
    return 2;
  }
  const options: FakeCameraOptions = {
    light: values.light,
    maxSessionsPerCamera: maxSessions,
    go2rtcLogLevel: values.verbose ? "debug" : "info",
  };
  if (values.go2rtc) options.go2rtcBin = values.go2rtc;
  if (values.ffmpeg) options.ffmpegBin = values.ffmpeg;
  if (values.scene === "dog-walk") {
    const photo = await ensureDogPhoto();
    if (!photo.path) {
      console.error(`fake-camera: no dog photo for --scene dog-walk: ${photo.skip}`);
      return 1;
    }
    options.dogWalk = { image: photo.path };
  }

  let fake: Awaited<ReturnType<typeof startFakeCamera>>;
  try {
    fake = await startFakeCamera(options);
  } catch (err) {
    console.error(`fake-camera: ${(err as Error).message}`);
    return 1;
  }
  const { ports } = fake;
  console.log("fake-camera: ready (synthetic cameras only, loopback only)");
  for (const c of fake.cameras) {
    console.log(
      `  ${c.id}: ${fake.rtspUrl(c.main.name)} (${c.main.width}x${c.main.height}), ` +
        `${fake.rtspUrl(c.sub.name)}, ONVIF 127.0.0.1:${c.onvifPort}`,
    );
  }
  console.log(`  go2rtc API http://127.0.0.1:${ports.go2rtcApi}/api/streams`);
  console.log(
    `  faults: curl -X POST 127.0.0.1:${ports.control}/faults ` +
      `-d '{"camera":"fake-1","kind":"drop","seconds":20}'   (kinds: drop, freeze, refuse)`,
  );
  console.log(`  status: curl 127.0.0.1:${ports.control}/status`);

  let stopping = false;
  const shutdown = async (code: number) => {
    if (stopping) return;
    stopping = true;
    console.log("fake-camera: stopping");
    await fake.stop();
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  const code = await fake.exited;
  if (!stopping) {
    console.error(`fake-camera: go2rtc exited unexpectedly (code ${code})`);
    await shutdown(1);
  }
  return 0;
}
