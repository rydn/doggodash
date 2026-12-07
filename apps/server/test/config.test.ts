import { settings as settingsTable } from "@doggodash/db";
import {
  defaultAnalyticsSettings,
  defaultBehaviourSettings,
  defaultStatsSettings,
  defaultVlmSettings,
  parseCameraConfig,
} from "@doggodash/shared";
import { describe, expect, it } from "vitest";
import { SettingsStore } from "../src/config.js";
import { collectSecrets, Secrets } from "../src/secrets.js";
import { memoryDb, testConfigs } from "./helpers.js";

describe("SettingsStore", () => {
  const { config } = testConfigs("/tmp/dd-test");

  it("returns the yaml layer when no rows exist", () => {
    const store = new SettingsStore(
      memoryDb(),
      config,
      { now: () => 1 },
      { localSupported: false },
    );
    expect(store.get()).toEqual({
      retentionDays: 14,
      minFreeGib: 100,
      minFreePercent: 10,
      notify: {
        cameraOffline: true,
        diskLow: true,
        recorderDegraded: true,
        anomalies: true,
        longBark: true,
        unknownAnimal: true,
        dailyDigest: false,
      },
      // Phase 6: behaviour settings, retention null (follow retentionDays), VLM off.
      analytics: { ...defaultAnalyticsSettings(), behaviour: defaultBehaviourSettings() },
      stats: defaultStatsSettings(),
      retention: null,
      vlm: defaultVlmSettings(),
    });
  });

  it("stores analytics leaves as rows", () => {
    const db = memoryDb();
    const store = new SettingsStore(db, config, { now: () => 5 });
    const next = store.patch({ analytics: { threshold: 0.8, protectedClasses: ["dog", "cat"] } });
    expect(next.analytics).toEqual({
      ...defaultAnalyticsSettings(),
      threshold: 0.8,
      protectedClasses: ["dog", "cat"],
    });
    const rows = db.db.select().from(settingsTable).all();
    expect(rows.map((r) => [r.key, r.value]).sort()).toEqual([
      ["analytics.protectedClasses", '["dog","cat"]'],
      ["analytics.threshold", "0.8"],
    ]);
    expect(store.reset("analytics.threshold").analytics.threshold).toBe(0.7);
    // The yaml layer is never mutated through a returned value.
    store.get().analytics.classes.pop();
    expect(store.defaults.analytics.classes).toHaveLength(4);
  });

  it("stores patches as rows that override the yaml, and notifies listeners", () => {
    const db = memoryDb();
    const store = new SettingsStore(db, config, { now: () => 5 });
    const seen: number[] = [];
    store.onChange((s) => seen.push(s.retentionDays));
    const next = store.patch({ retentionDays: 7, notify: { diskLow: false } });
    expect(next).toMatchObject({
      retentionDays: 7,
      minFreeGib: 100,
      notify: { diskLow: false, cameraOffline: true },
    });
    expect(seen).toEqual([7]);
    const rows = db.db.select().from(settingsTable).all();
    expect(rows.map((r) => [r.key, r.value, r.updatedMs]).sort()).toEqual([
      ["notify.diskLow", "false", 5],
      ["retentionDays", "7", 5],
    ]);
    expect(store.reset("retentionDays").retentionDays).toBe(14);
  });

  it("stores identity as one row and merges partial identity and embed patches", () => {
    const db = memoryDb();
    const store = new SettingsStore(db, config, { now: () => 5 });
    store.patch({ analytics: { identity: { minScore: 0.6 } } });
    const next = store.patch({ analytics: { identity: { embed: { maxPerTrack: 10 } } } });
    const defaults = defaultAnalyticsSettings().identity;
    expect(next.analytics.identity).toEqual({
      ...defaults,
      minScore: 0.6,
      embed: { ...defaults.embed, maxPerTrack: 10 },
    });
    const rows = db.db.select().from(settingsTable).all();
    expect(rows.map((r) => r.key)).toEqual(["analytics.identity"]);
    expect(store.reset("analytics.identity").analytics.identity).toEqual(defaults);
  });

  it("stores the stats alert toggles as notify leaves", () => {
    const db = memoryDb();
    const store = new SettingsStore(db, config, { now: () => 5 });
    const next = store.patch({ notify: { anomalies: false, unknownAnimal: false } });
    expect(next.notify).toEqual({
      cameraOffline: true,
      diskLow: true,
      recorderDegraded: true,
      anomalies: false,
      longBark: true,
      unknownAnimal: false,
      dailyDigest: false,
    });
    const rows = db.db.select().from(settingsTable).all();
    expect(rows.map((r) => [r.key, r.value]).sort()).toEqual([
      ["notify.anomalies", "false"],
      ["notify.unknownAnimal", "false"],
    ]);
    expect(store.reset("notify.anomalies").notify.anomalies).toBe(true);
  });

  it("stores stats as one row and merges partial stats patches", () => {
    const db = memoryDb();
    const store = new SettingsStore(db, config, { now: () => 5 });
    const seen: number[] = [];
    store.onChange((s) => seen.push(s.stats.night.startHour));
    store.patch({ stats: { night: { startHour: 21 } } });
    const next = store.patch({
      stats: { anomaly: { k: 4 }, alerts: { quietHours: { startHour: 23, endHour: 6 } } },
    });
    const defaults = defaultStatsSettings();
    expect(next.stats).toEqual({
      night: { ...defaults.night, startHour: 21 },
      anomaly: { ...defaults.anomaly, k: 4 },
      alerts: { ...defaults.alerts, quietHours: { startHour: 23, endHour: 6 } },
      digestHour: defaults.digestHour,
    });
    expect(seen).toEqual([21, 21]);
    const rows = db.db.select().from(settingsTable).all();
    expect(rows.map((r) => r.key)).toEqual(["stats"]);
    // A merge that ends up invalid (night start = end) is refused and stores nothing.
    expect(() => store.patch({ stats: { night: { endHour: 21 } } })).toThrow();
    expect(store.get().stats.night).toEqual({ startHour: 21, endHour: 7 });
    expect(store.reset("stats").stats).toEqual(defaults);
  });

  it("gives settings stored before phase 5 the stats defaults and alert toggles", () => {
    const db = memoryDb();
    db.db
      .insert(settingsTable)
      .values([
        { key: "notify.diskLow", value: "false", updatedMs: 1 },
        { key: "stats", value: '{"night":{"startHour":5,"endHour":5}}', updatedMs: 1 },
      ])
      .run();
    const store = new SettingsStore(db, config, { now: () => 1 });
    const settings = store.get();
    expect(settings.notify).toMatchObject({ diskLow: false, anomalies: true, longBark: true });
    // An invalid stats row is ignored like any other.
    expect(settings.stats).toEqual(defaultStatsSettings());
  });

  it("defaults the caption provider by platform: local on macOS arm64, off elsewhere", () => {
    const mac = new SettingsStore(memoryDb(), config, { now: () => 1 }, { localSupported: true });
    expect(mac.get().vlm).toEqual(defaultVlmSettings({ localSupported: true }));
    expect(mac.get().vlm.provider).toBe("local");
    expect(mac.get().vlm.enabled).toBe(false);
    const linux = new SettingsStore(
      memoryDb(),
      config,
      { now: () => 1 },
      { localSupported: false },
    );
    expect(linux.get().vlm.provider).toBe("off");
  });

  it("fills the provider of a VLM row stored before providers, never with gemini", () => {
    for (const localSupported of [true, false]) {
      const db = memoryDb();
      const { provider: _p, digestProse: _d, gemini: _g, ...old } = defaultVlmSettings();
      db.db
        .insert(settingsTable)
        .values({ key: "vlm", value: JSON.stringify({ ...old, enabled: true }), updatedMs: 1 })
        .run();
      const vlm = new SettingsStore(db, config, { now: () => 1 }, { localSupported }).get().vlm;
      expect(vlm.enabled).toBe(true);
      expect(vlm.provider).toBe(localSupported ? "local" : "off");
      expect(vlm.gemini.acknowledgedMs).toBeNull();
    }
  });

  it("ignores unknown or invalid rows", () => {
    const db = memoryDb();
    db.db
      .insert(settingsTable)
      .values([
        { key: "retentionDays", value: "9999", updatedMs: 1 },
        { key: "minFreeGib", value: "not json", updatedMs: 1 },
        { key: "somethingElse", value: "1", updatedMs: 1 },
        { key: "minFreePercent", value: "5", updatedMs: 1 },
      ])
      .run();
    const store = new SettingsStore(db, config, { now: () => 1 });
    expect(store.get()).toMatchObject({ retentionDays: 14, minFreeGib: 100, minFreePercent: 5 });
  });
});

describe("secrets", () => {
  it("does not mask short values as literals, only inside URL credentials", () => {
    const secrets = new Secrets(["dev", "devpass-long"]);
    expect(secrets.values).toEqual(["devpass-long"]);
    expect(secrets.redact("loaded config/server.dev.yaml")).toBe("loaded config/server.dev.yaml");
    const url = secrets.redact("rtsp://dev:dev@127.0.0.1:18554/fake-1-main");
    expect(url).not.toContain("dev:dev@");
    expect(url).toContain("fake-1-main");
    expect(secrets.redact("token devpass-long")).not.toContain("devpass-long");
  });

  it("collects passwords, usernames, talkback hashes and the ntfy token", () => {
    const cameras = parseCameraConfig(`version: 1
cameras:
  - id: cam
    name: Cam
    host: 127.0.0.1
    rtsp: { username: camuser, password: "p@ss word" }
    onvif: { port: 2020 }
    talkback: { cloud_password_hash: "0123456789abcdef0123456789abcdef" }
`);
    const values = collectSecrets(cameras, { DOGGODASH_NTFY_TOKEN: "tk_abc" });
    expect(values.sort()).toEqual(
      ["0123456789abcdef0123456789abcdef", "camuser", "p@ss word", "tk_abc"].sort(),
    );
    const secrets = new Secrets(values);
    expect(secrets.redact("rtsp://camuser:p%40ss%20word@h/x tk_abc")).not.toMatch(
      /camuser|p%40ss|tk_abc/,
    );
  });
});
