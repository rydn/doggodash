// onvif: device info, profiles, stream URIs, presets, PTZ status and a PullPoint event capture.
// --move does a short ContinuousMove + Stop and returns to a preset; it is never on by default.

import { type NotificationMessage, Onvif } from "onvif";
import { type Context, hostInfo, SCHEMA_VERSION } from "../context.js";
import { sleep } from "../proc.js";
import { onvifClock } from "./offline-check.js";

export interface OnvifOptions {
  eventsS: number;
  move: boolean;
  timeoutMs: number;
  fixturesDir?: string | undefined;
}

type Step<T> = { ok: true; value: T } | { ok: false; error: string };

async function step<T>(ctx: Context, name: string, fn: () => Promise<T>): Promise<Step<T>> {
  try {
    const value = await fn();
    return { ok: true, value };
  } catch (err) {
    const error = ctx.scrub.text((err as Error).message ?? String(err));
    ctx.warn(`${name}: ${error}`);
    return { ok: false, error };
  }
}

/** Topic string of a notification, whatever shape the library hands us. */
export function topicOf(msg: NotificationMessage): string {
  const t = (msg as { topic?: { _?: unknown } }).topic?._;
  return typeof t === "string" ? t : JSON.stringify(t ?? null);
}

/**
 * Topic paths advertised by GetEventProperties' parsed topicSet: every node with topic: true,
 * plus the data item names, e.g. "ruleEngine/cellMotionDetector/motion [IsMotion]".
 */
export function advertisedTopics(topicSet: unknown, prefix = ""): string[] {
  if (typeof topicSet !== "object" || topicSet === null || Array.isArray(topicSet)) return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(topicSet)) {
    if (typeof value !== "object" || value === null || key === "messageDescription") continue;
    const path = prefix ? `${prefix}/${key}` : key;
    const node = value as Record<string, unknown>;
    if (node["topic"] === true) {
      const data = (node["messageDescription"] as { data?: { simpleItemDescription?: unknown } })
        ?.data?.simpleItemDescription;
      const names = (Array.isArray(data) ? data : data ? [data] : [])
        .map((d) => (d as { name?: unknown }).name)
        .filter((n): n is string => typeof n === "string");
      out.push(names.length > 0 ? `${path} [${names.join(", ")}]` : path);
    }
    out.push(...advertisedTopics(node, path));
  }
  return out;
}

/** Simple items (name -> value) of a notification, for a readable log line. */
export function simpleItems(msg: NotificationMessage): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const m = (msg as unknown as { message?: { message?: Record<string, unknown> } }).message
    ?.message;
  for (const part of ["source", "key", "data"]) {
    const section = m?.[part] as { simpleItem?: unknown } | undefined;
    const items = section?.simpleItem;
    for (const item of Array.isArray(items) ? items : items ? [items] : []) {
      const attrs = (item as { $?: { Name?: unknown; Value?: unknown } }).$;
      if (attrs && typeof attrs.Name === "string") out[`${part}.${attrs.Name}`] = attrs.Value;
    }
  }
  return out;
}

export async function onvifCommand(ctx: Context, o: OnvifOptions) {
  let failures = 0;
  for (const target of ctx.targets) {
    const cam = target.camera;
    if (!cam) continue;
    if (ctx.dryRun) {
      ctx.log(
        `${target.id}: would connect to ONVIF http://${cam.host}:${cam.onvif.port}/onvif/device_service ` +
          `as ${cam.rtsp.username}; events ${o.eventsS} s; move ${o.move ? "YES" : "no"}`,
      );
      continue;
    }
    ctx.log(`${target.id}: connecting to ONVIF on port ${cam.onvif.port}`);
    const device = new Onvif({
      hostname: cam.host,
      port: cam.onvif.port,
      username: cam.rtsp.username,
      password: cam.rtsp.password,
      timeout: o.timeoutMs,
    });
    const doc: Record<string, unknown> = {
      schema_version: SCHEMA_VERSION,
      kind: "onvif",
      camera: target.id,
      name: cam.name,
      measured_at: new Date().toISOString(),
      host: hostInfo({}),
    };

    const connected = await step(ctx, "connect", () => device.connect());
    if (!connected.ok) {
      failures += 1;
      doc["error"] = connected.error;
      ctx.log(
        `${target.id}: wrote ${ctx.writeFixture(`${target.id}.onvif.json`, doc, o.fixturesDir)}`,
      );
      continue;
    }
    // The library's timeShift is not a usable drift figure; measure it like offline-check does.
    doc["clock"] = await onvifClock(cam.host, cam.onvif.port, o.timeoutMs);
    doc["services"] = device.services.map((s) => ({ namespace: s.namespace, version: s.version }));

    const info = await step(ctx, "GetDeviceInformation", () =>
      device.device.getDeviceInformation(),
    );
    doc["device_information"] = info.ok ? info.value : { error: info.error };
    if (info.ok) {
      ctx.log(
        `${target.id}: ${info.value.manufacturer} ${info.value.model} fw ${info.value.firmwareVersion}`,
      );
    }

    const profiles = await step(ctx, "GetProfiles", () => device.media.getProfiles());
    const profileDocs: unknown[] = [];
    const tokens = profiles.ok ? profiles.value.map((p) => p.token) : [];
    for (const p of profiles.ok ? profiles.value : []) {
      const uri = await step(ctx, `GetStreamUri ${p.token}`, () =>
        device.media.getStreamUri({ profileToken: p.token, protocol: "RTSP" }),
      );
      const enc = p.videoEncoderConfiguration;
      profileDocs.push({
        token: p.token,
        name: p.name,
        video_encoder: enc
          ? {
              encoding: enc.encoding,
              resolution: enc.resolution,
              quality: enc.quality,
              rate_control: enc.rateControl,
              h264: enc.H264,
            }
          : null,
        audio_encoder: p.audioEncoderConfiguration ?? null,
        ptz_configuration: p.PTZConfiguration ? { token: p.PTZConfiguration.token } : null,
        stream_uri: uri.ok ? uri.value.uri : { error: uri.error },
      });
      ctx.log(
        `${target.id}: profile ${p.token} "${p.name}" ${uri.ok ? uri.value.uri : "(no uri)"}`,
      );
    }
    doc["profiles"] = profiles.ok ? profileDocs : { error: profiles.error };

    const ptzToken = profiles.ok
      ? (profiles.value.find((p) => p.PTZConfiguration)?.token ?? tokens[0])
      : undefined;
    let presetToken: string | undefined;
    if (ptzToken !== undefined) {
      const presets = await step(ctx, "GetPresets", () =>
        device.ptz.getPresets({ profileToken: ptzToken }),
      );
      doc["presets"] = presets.ok ? presets.value : { error: presets.error };
      if (presets.ok) {
        presetToken = presets.value[0]?.token;
        ctx.log(`${target.id}: ${presets.value.length} preset(s)`);
      }
      const status = await step(ctx, "GetStatus", () =>
        device.ptz.getStatus({ profileToken: ptzToken }),
      );
      doc["ptz_status"] = status.ok ? status.value : { error: status.error };
      if (status.ok)
        ctx.log(`${target.id}: PTZ status ${JSON.stringify(status.value.moveStatus ?? null)}`);

      if (o.move) {
        ctx.warn(`${target.id}: --move: panning for 1 s, then stopping`);
        const moved = await step(ctx, "ContinuousMove", async () => {
          await device.ptz.continuousMove({ profileToken: ptzToken, velocity: { x: 0.3, y: 0 } });
          await sleep(1000);
          const during = await device.ptz.getStatus({ profileToken: ptzToken });
          await device.ptz.stop({ profileToken: ptzToken, panTilt: true, zoom: true });
          await sleep(1000);
          const after = await device.ptz.getStatus({ profileToken: ptzToken });
          if (presetToken !== undefined) {
            await device.ptz.gotoPreset({ profileToken: ptzToken, presetToken });
          } else {
            await device.ptz.continuousMove({
              profileToken: ptzToken,
              velocity: { x: -0.3, y: 0 },
            });
            await sleep(1000);
            await device.ptz.stop({ profileToken: ptzToken, panTilt: true, zoom: true });
          }
          return {
            status_during_move: during,
            status_after_stop: after,
            returned_to: presetToken ?? "reverse-move",
          };
        });
        doc["move"] = moved.ok ? moved.value : { error: moved.error };
      }
    } else {
      doc["presets"] = null;
      doc["ptz_status"] = null;
    }

    const props = await step(ctx, "GetEventProperties", () => device.events.getEventProperties());
    if (props.ok) {
      const advertised = advertisedTopics(props.value.topicSet);
      doc["event_properties"] = {
        fixed_topic_set: props.value.fixedTopicSet ?? null,
        topics: advertised,
      };
      ctx.log(`${target.id}: ${advertised.length} advertised event topic(s)`);
    } else {
      doc["event_properties"] = { error: props.error };
    }

    if (o.eventsS > 0) {
      const topics = new Map<string, number>();
      const samples: unknown[] = [];
      const errors = new Map<string, number>();
      const onEvent = (msg: NotificationMessage) => {
        const topic = topicOf(msg);
        topics.set(topic, (topics.get(topic) ?? 0) + 1);
        const items = simpleItems(msg);
        if (samples.length < 50) samples.push({ at: new Date().toISOString(), topic, items });
        ctx.log(`${target.id}: event ${topic} ${JSON.stringify(items)}`);
      };
      const onError = (err: Error) => {
        const message = ctx.scrub.text(err.message);
        if (!errors.has(message)) ctx.warn(`${target.id}: event error: ${message}`);
        errors.set(message, (errors.get(message) ?? 0) + 1);
      };
      ctx.log(`${target.id}: subscribing to events (PullPoint) for ${o.eventsS} s`);
      device.on(Onvif.EVENT_ERROR, onError);
      device.on(Onvif.EVENT, onEvent); // the first listener creates the pull-point subscription
      await sleep(o.eventsS * 1000);
      device.off(Onvif.EVENT, onEvent); // the last removal unsubscribes
      device.off(Onvif.EVENT_ERROR, onError);
      doc["events"] = {
        duration_s: o.eventsS,
        topics: Object.fromEntries(topics),
        samples,
        errors: Object.fromEntries(errors),
      };
      const errorCount = [...errors.values()].reduce((a, b) => a + b, 0);
      ctx.log(
        `${target.id}: ${topics.size} distinct topic(s), ${samples.length} sample(s)` +
          (errorCount > 0 ? `, ${errorCount} pull error(s)` : ""),
      );
    }

    await step(ctx, "close", () => device.close());
    ctx.log(
      `${target.id}: wrote ${ctx.writeFixture(`${target.id}.onvif.json`, doc, o.fixturesDir)}`,
    );
  }
  return failures === 0 ? 0 : 1;
}
