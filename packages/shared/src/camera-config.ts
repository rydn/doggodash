import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, YAMLParseError } from "yaml";
import { z } from "zod";

/** Default location of the local (gitignored) camera config, relative to the repo root. */
export const DEFAULT_CAMERA_CONFIG_PATH = fileURLToPath(
  new URL("../../../config/cameras.local.yaml", import.meta.url),
);

/** The committed template that the missing-file error points to. */
export const EXAMPLE_CAMERA_CONFIG_PATH = "config/cameras.example.yaml";

/** Environment variable that overrides the config path. */
export const CAMERA_CONFIG_ENV = "DOGGODASH_CAMERAS";

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HOSTNAME =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const ALL_NUMERIC_DOTTED = /^[\d.]+$/;

const port = z.number().int().min(1).max(65535);
const path = z
  .string()
  .min(1)
  .regex(/^[^\s/?#][^\s?#]*$/, "must be a path without a leading slash, spaces, ? or #");

const host = z
  .string()
  .refine(
    (h) => (ALL_NUMERIC_DOTTED.test(h) ? IPV4.test(h) : HOSTNAME.test(h)),
    "must be an IPv4 address or a hostname",
  );

export const cameraSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "must be a lowercase slug of at most 32 chars"),
  name: z.string().min(1),
  host,
  rtsp: z.strictObject({
    port: port.default(554),
    username: z.string().min(1),
    password: z.string().min(1),
    main_path: path.default("stream1"),
    sub_path: path.default("stream2"),
  }),
  onvif: z.strictObject({
    port: port.default(2020),
  }),
  talkback: z
    .strictObject({
      cloud_password_hash: z
        .string()
        .regex(
          /^([0-9A-Fa-f]{32}|[0-9A-Fa-f]{64})$/,
          "must be the 32 or 64 hex char hash go2rtc uses, never the plain cloud password",
        ),
    })
    .optional(),
});

export const cameraConfigSchema = z
  .strictObject({
    version: z.literal(1),
    cameras: z.array(cameraSchema).min(1),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    config.cameras.forEach((cam, i) => {
      if (seen.has(cam.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["cameras", i, "id"],
          message: `duplicate camera id "${cam.id}"`,
        });
      }
      seen.add(cam.id);
    });
  });

export type CameraConfig = z.infer<typeof cameraConfigSchema>;
export type Camera = z.infer<typeof cameraSchema>;
export type StreamKind = "main" | "sub";

export class CameraConfigError extends Error {
  override name = "CameraConfigError";
}

/** Resolve the config path: explicit argument, then $DOGGODASH_CAMERAS, then the default. */
export function resolveCameraConfigPath(path?: string): string {
  return path ?? process.env[CAMERA_CONFIG_ENV] ?? DEFAULT_CAMERA_CONFIG_PATH;
}

/** Parse and validate config text (already read from disk). Error messages never echo values. */
export function parseCameraConfig(text: string, source = "camera config"): CameraConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    // YAML errors quote the offending source line, which may hold a password: report position only.
    if (err instanceof YAMLParseError) {
      const at = err.linePos?.[0];
      const where = at ? ` at line ${at.line}, column ${at.col}` : "";
      throw new CameraConfigError(`${source}: invalid YAML${where} (${err.code})`);
    }
    throw new CameraConfigError(`${source}: invalid YAML`);
  }
  const result = cameraConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("\n");
    throw new CameraConfigError(`${source} is invalid:\n${issues}`);
  }
  return result.data;
}

/**
 * Load the local camera config. Fails if the file is missing (pointing to the example) or,
 * on POSIX, if group or other users have any access to it.
 */
export function loadCameraConfig(path?: string): CameraConfig {
  const file = resolveCameraConfigPath(path);
  let mode: number;
  try {
    mode = statSync(file).mode;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CameraConfigError(
        `camera config not found at ${file}. Copy ${EXAMPLE_CAMERA_CONFIG_PATH} to ` +
          `config/cameras.local.yaml (or set ${CAMERA_CONFIG_ENV}), fill it in and chmod 600 it.`,
      );
    }
    throw err;
  }
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    const octal = (mode & 0o777).toString(8).padStart(3, "0");
    throw new CameraConfigError(
      `camera config ${file} has mode ${octal}, which lets other users read the camera ` +
        `passwords. Run: chmod 600 ${file}`,
    );
  }
  return parseCameraConfig(readFileSync(file, "utf8"), file);
}

/** Build the credential-bearing RTSP URL of a camera stream. Never print the result raw. */
export function rtspUrl(cam: Camera, kind: StreamKind): string {
  const { username, password, port: rtspPort, main_path, sub_path } = cam.rtsp;
  const streamPath = kind === "main" ? main_path : sub_path;
  const user = encodeURIComponent(username);
  const pass = encodeURIComponent(password);
  return `rtsp://${user}:${pass}@${cam.host}:${rtspPort}/${streamPath}`;
}

/** Every secret in the config, for redact(). */
export function configSecrets(config: CameraConfig): string[] {
  return config.cameras.flatMap((cam) => [
    cam.rtsp.password,
    ...(cam.talkback ? [cam.talkback.cloud_password_hash] : []),
  ]);
}
