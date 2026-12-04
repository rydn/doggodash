// `pnpm fake-camera [--light] [--scene dog-walk|dog-walk-small|two-dogs] [--dog-height F]
//   [--ir-after S] [--audio tone|barks] [--max-sessions N]
//   [--go2rtc PATH] [--ffmpeg PATH] [--verbose]`

import { parseArgs } from "node:util";
import { AUDIO_SCENES, isAudioScene } from "./audio-scenes.js";
import { type FakeCameraOptions, startFakeCamera } from "./fake-camera.js";
import { ensureDogPhoto } from "./fixtures.js";
import { dogWalkLayout, isDogWalkScene, isTwoDogsScene, SCENE_NAMES } from "./scenes.js";

const USAGE = `Usage: pnpm fake-camera [options]

Starts two synthetic cameras (fake-1, fake-2) on 127.0.0.1 for development and tests.
They never touch a real camera.

Options:
  --light             1280x720 main streams instead of 2880x1620 (less CPU)
  --scene NAME        a public-domain dog photo walks across fake-1 (fetched once into
                      .dev-data/fixtures/dog.jpg, sha256-pinned); default: test picture only.
                      dog-walk: about a third of the frame high, rests near the bottom;
                      dog-walk-small: 12% of the frame high (too small for the sub stream),
                      rests at the frame centre on the 2x2 main-stream tile seams;
                      two-dogs: two dogs (the photo, and a mirrored recoloured copy) walk in,
                      play, rest, run and leave on a 60 s wall-clock cycle (src/two-dogs.ts)
  --dog-height F      with --scene: the dog's height as a fraction of the frame height (0 < F <= 1)
  --ir-after S        with --scene two-dogs: the picture turns greyscale (IR mode) S seconds
                      after start
  --audio NAME        audio of both cameras: tone (default, a sine per camera) or barks (marker
                      bursts, 1 kHz + 2 kHz, on a 44 s wall-clock cycle shared with the dog-walk
                      scene: 6 bursts 12 s in, 3 bursts 38 s in, -60 dBFS noise between)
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
        "dog-height": { type: "string" },
        "ir-after": { type: "string" },
        audio: { type: "string" },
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
  const audio = values.audio;
  if (audio !== undefined && !isAudioScene(audio)) {
    console.error(`unknown --audio ${audio} (known: ${AUDIO_SCENES.join(", ")})`);
    return 2;
  }
  const scene = values.scene;
  if (scene !== undefined && !isDogWalkScene(scene) && !isTwoDogsScene(scene)) {
    console.error(`unknown --scene ${scene} (known: ${SCENE_NAMES.join(", ")})`);
    return 2;
  }
  let irAfterS: number | undefined;
  if (values["ir-after"] !== undefined) {
    const text = values["ir-after"];
    if (scene === undefined || !isTwoDogsScene(scene)) {
      console.error("--ir-after needs --scene two-dogs");
      return 2;
    }
    irAfterS = /^\d*\.?\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isFinite(irAfterS)) {
      console.error(`--ir-after must be a number of seconds >= 0, got ${text}`);
      return 2;
    }
  }
  let heightFraction: number | undefined;
  if (values["dog-height"] !== undefined) {
    if (scene === undefined) {
      console.error("--dog-height needs --scene");
      return 2;
    }
    if (isTwoDogsScene(scene)) {
      console.error("--dog-height does not apply to --scene two-dogs");
      return 2;
    }
    // Number("") is 0 and Number(" 0.1") is 0.1: only plain decimals are accepted.
    const text = values["dog-height"];
    heightFraction = /^\d*\.?\d+$/.test(text) ? Number(text) : Number.NaN;
    try {
      dogWalkLayout({ scene, heightFraction });
    } catch {
      console.error(`--dog-height must be a fraction of the frame height in (0, 1], got ${text}`);
      return 2;
    }
  }
  const options: FakeCameraOptions = {
    light: values.light,
    maxSessionsPerCamera: maxSessions,
    go2rtcLogLevel: values.verbose ? "debug" : "info",
  };
  if (audio !== undefined) options.audio = audio;
  if (values.go2rtc) options.go2rtcBin = values.go2rtc;
  if (values.ffmpeg) options.ffmpegBin = values.ffmpeg;
  if (scene !== undefined) {
    const photo = await ensureDogPhoto();
    if (!photo.path) {
      console.error(`fake-camera: no dog photo for --scene ${scene}: ${photo.skip}`);
      return 1;
    }
    if (isTwoDogsScene(scene)) {
      options.twoDogs = { image: photo.path, ...(irAfterS === undefined ? {} : { irAfterS }) };
    } else {
      options.dogWalk = {
        image: photo.path,
        scene,
        ...(heightFraction === undefined ? {} : { heightFraction }),
      };
    }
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
    const dog = c.twoDogs
      ? `, two-dogs${irAfterS === undefined ? "" : ` (greyscale after ${irAfterS} s)`}`
      : c.dogLayout
        ? `, ${scene ?? "dog-walk"} (dog ${Math.round(c.dogLayout.heightFraction * 100)}% high)`
        : "";
    console.log(
      `  ${c.id}: ${fake.rtspUrl(c.main.name)} (${c.main.width}x${c.main.height}), ` +
        `${fake.rtspUrl(c.sub.name)}, ONVIF 127.0.0.1:${c.onvifPort}${dog}`,
    );
  }
  console.log(`  go2rtc API http://127.0.0.1:${ports.go2rtcApi}/api/streams`);
  console.log(
    `  faults: curl -X POST 127.0.0.1:${ports.control}/faults ` +
      `-d '{"camera":"fake-1","kind":"drop","seconds":20}'   (kinds: drop, freeze, refuse; ` +
      `"stream":"main" hits only the main stream)`,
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
