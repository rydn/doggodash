// Tests for scripts/check-private.mjs. Every private-looking value is assembled at runtime from
// parts, so this file itself passes the guard.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { candidateFiles, run, scanPath, scanText, secretsFromConfig } from "./check-private.mjs";

const ip = (...o) => o.join(".");
const mac = (...o) => o.join(":");
const rules = (text, secrets) => scanText(text, secrets).map((h) => `${h.line}:${h.rule}`);

describe("scanText pattern rules", () => {
  it("flags RFC 1918 addresses", () => {
    assert.deepEqual(rules(`a ${ip(192, 168, 1, 20)} b`), ["1:private-ipv4-192.168"]);
    assert.deepEqual(rules(`x\nhost=${ip(10, 0, 0, 5)}:554`), ["2:private-ipv4-10"]);
    assert.deepEqual(rules(`${ip(172, 16, 0, 1)} ${ip(172, 31, 255, 254)}`), [
      "1:private-ipv4-172.16-31",
    ]);
    assert.deepEqual(rules(`cidr ${ip(192, 168, 68, 0)}/22`), ["1:private-ipv4-192.168"]);
  });

  it("allows documentation, public and non-address numbers", () => {
    const ok = [
      `doc ${ip(192, 0, 2, 10)} ${ip(198, 51, 100, 7)} ${ip(203, 0, 113, 9)}`,
      `public ${ip(172, 15, 0, 1)} ${ip(172, 32, 0, 1)} ${ip(8, 8, 8, 8)} ${ip(127, 0, 0, 1)}`,
      "version 10.2.3 and 1.10.0.4 and 110.0.0.1",
      `too many octets ${ip(10, 0, 0, 1, 5)}`,
      "subnet 192.168.x.x and 10.x are prose",
      "timestamps 12:34:56 and hashes deadbeefcafe",
      `pinned wheel nvidia_curand_cu12-${ip(10, 3, 10, 19)}-py3-none-manylinux_2_27_x86_64.whl`,
    ];
    for (const line of ok) assert.deepEqual(rules(line), [], line);
    // Only that exact version: a neighbouring address is still flagged.
    assert.deepEqual(rules(`host ${ip(10, 3, 10, 20)}`), ["1:private-ipv4-10"]);
  });

  it("flags MAC addresses in either separator style, but not reserved ones", () => {
    assert.deepEqual(rules(`mac ${mac("a4", "5e", "60", "c1", "02", "ff")}`), ["1:mac-address"]);
    assert.deepEqual(rules(`MAC ${["A4", "5E", "60", "C1", "02", "FF"].join("-")}`), [
      "1:mac-address",
    ]);
    assert.deepEqual(rules(mac("00", "00", "00", "00", "00", "00")), []);
    assert.deepEqual(rules(mac("ff", "ff", "ff", "ff", "ff", "ff")), []);
    assert.deepEqual(rules(mac("00", "00", "5e", "00", "53", "01")), []);
    // An IPv6 address is not a MAC.
    assert.deepEqual(rules("fe80:0:0:0:aa:bb:cc:dd"), []);
  });

  it("flags exact firmware build strings", () => {
    assert.deepEqual(rules(`fw 1.2.3 ${"Build"} 240101 Rel.1n`), ["1:firmware-build"]);
    assert.deepEqual(rules("fw 1.4.x"), []);
  });

  it("flags Google API key shapes, but not shorter, longer or placeholder values", () => {
    // Built at run time so this file never holds a key-shaped literal itself.
    const fake = `${"AI"}za${"Ab0_-".repeat(7)}`;
    assert.equal(fake.length, 39);
    assert.deepEqual(rules(`key: ${fake}`), ["1:google-api-key"]);
    assert.deepEqual(rules(`x-goog-api-key="${fake}"`), ["1:google-api-key"]);
    assert.deepEqual(rules(`${fake}X`), []);
    assert.deepEqual(rules(fake.slice(0, -1)), []);
    assert.deepEqual(rules("key: test-key-not-real"), []);
  });

  it("reports each rule once per line", () => {
    const line = `${ip(10, 1, 1, 1)} ${ip(10, 1, 1, 2)}`;
    assert.deepEqual(rules(line), ["1:private-ipv4-10"]);
  });
});

describe("scanPath", () => {
  it("refuses model weights, trained heads, exports and Python caches", () => {
    const cases = {
      "models/rtmpose-m-ap10k.onnx": ["model-weights"],
      "models/vlm/qwen3-vl-2b-instruct-q4_k_m.gguf": ["model-weights", "vlm-model-dir"],
      "models/vlm/README.txt": ["vlm-model-dir"],
      "tools/behaviour-head/out/head.pt": ["model-weights"],
      "x/weights.PTH": ["model-weights"],
      "x/model.safetensors": ["model-weights"],
      "x/arrays.npz": ["model-weights"],
      "bin/llama-server": ["llama-server-binary"],
      "models/behaviour-head.json": ["trained-head"],
      "models/behaviour-head-2026-12-07.json": ["trained-head"],
      "models/posture-head.json": ["trained-head"],
      "models/bark-head.json": ["trained-head"],
      "data/exports/behaviour-2026-12-07/windows.jsonl": ["behaviour-export", "exports-dir"],
      "windows.jsonl": ["behaviour-export"],
      "tools/x/__pycache__/m.cpython-312.pyc": ["python-cache"],
      "tools/x/m.pyc": ["python-cache"],
    };
    for (const [file, expected] of Object.entries(cases)) {
      assert.deepEqual(scanPath(file), expected, file);
    }
  });

  it("allows synthetic fixtures, docs and source files", () => {
    for (const file of [
      "crates/dd-vision/tests/fixtures/behaviour_reference.json",
      "crates/dd-vision/tests/fixtures/rtmpose_reference.json",
      "models/MODELS.md",
      "tools/behaviour-head/train.py",
      "apps/server/src/behaviour/export.ts",
      "tools/fetch-vlm/fetch_vlm.py",
      "docs/onnx-notes.md",
    ]) {
      assert.deepEqual(scanPath(file), [], file);
    }
  });
});

describe("local config values", () => {
  const user = ["kennel", "watch"].join("");
  const pass = ["S3cret", "!#x"].join("");
  const host = ["cam", "garden", "lan"].join(".");
  const config = [
    "version: 1",
    "cameras:",
    "  - id: yard",
    `    host: ${host} # comment`,
    "    rtsp:",
    `      username: ${user}`,
    `      password: "${pass}"`,
    "      main_path: stream1",
    "  - id: yard-2",
    `    host: '${ip(192, 0, 2, 4)}'`,
    `      username: ${user}`,
    "      password: abc",
  ].join("\n");

  it("parses host, username and password, quoted or not, and skips short values", () => {
    const secrets = secretsFromConfig(config);
    assert.deepEqual(secrets.sort(), [host, user, pass, ip(192, 0, 2, 4)].sort());
  });

  it("flags lines that contain a config value, case-insensitively", () => {
    const secrets = secretsFromConfig(config);
    assert.deepEqual(rules(`login as ${user.toUpperCase()}`, secrets), [
      "1:local-camera-config-value",
    ]);
    assert.deepEqual(rules(`x\nrtsp://a:${pass}@h/`, secrets), ["2:local-camera-config-value"]);
    assert.deepEqual(rules("nothing here", secrets), []);
  });
});

describe("run over a git repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "check-private-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  const user = ["yard", "keeper"].join("");
  const pass = ["pw", "-", "7781", "zz"].join("");

  git("init", "-q");
  mkdirSync(join(dir, "config"));
  writeFileSync(join(dir, ".gitignore"), "config/*.local.yaml\nignored.md\n");
  writeFileSync(
    join(dir, "config/cameras.local.yaml"),
    `cameras:\n  - host: ${ip(10, 9, 8, 7)}\n    username: ${user}\n    password: ${pass}\n`,
  );
  writeFileSync(join(dir, "tracked.md"), `ok\nuser ${user}\n`);
  writeFileSync(join(dir, "untracked.md"), `\n\nrouter ${ip(192, 168, 0, 1)}\n`);
  writeFileSync(join(dir, "ignored.md"), `secret ${pass}\n`);
  writeFileSync(join(dir, "binary.bin"), Buffer.from([0, 1, 2, 0x31, 0x30, 0x2e]));
  git("add", "tracked.md");

  it("lists tracked, staged and untracked files, but not ignored ones", () => {
    const files = candidateFiles(dir);
    assert.ok(files.includes("tracked.md"));
    assert.ok(files.includes("untracked.md"));
    assert.ok(!files.includes("ignored.md"));
    assert.ok(!files.includes("config/cameras.local.yaml"));
  });

  it("finds the leaks with file, line and rule", () => {
    const { findings, secretsChecked } = run({
      root: dir,
      configPath: join(dir, "config/cameras.local.yaml"),
    });
    assert.equal(secretsChecked, 3);
    assert.deepEqual(
      findings.map((f) => `${f.file}:${f.line} ${f.rule}`),
      ["tracked.md:2 local-camera-config-value", "untracked.md:3 private-ipv4-192.168"],
    );
  });

  it("the CLI exits 1 and never prints the matched values", () => {
    const script = fileURLToPath(new URL("./check-private.mjs", import.meta.url));
    const res = spawnSync(process.execPath, [script, "--root", dir], { encoding: "utf8" });
    assert.equal(res.status, 1);
    const out = res.stdout + res.stderr;
    assert.match(out, /tracked\.md:2 local-camera-config-value/);
    for (const v of [user, pass, ip(192, 168, 0, 1), ip(10, 9, 8, 7)]) {
      assert.ok(!out.includes(v), "output leaked a matched value");
    }
  });

  it("reports refused paths without a line number, even for binary files", () => {
    mkdirSync(join(dir, "models"), { recursive: true });
    writeFileSync(join(dir, "models/pose.onnx"), Buffer.from([0, 1, 2, 3]));
    git("add", "models/pose.onnx");
    const script = fileURLToPath(new URL("./check-private.mjs", import.meta.url));
    const res = spawnSync(process.execPath, [script, "--root", dir], { encoding: "utf8" });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /^models\/pose\.onnx model-weights$/m);
    git("rm", "-q", "--cached", "models/pose.onnx");
    rmSync(join(dir, "models"), { recursive: true });
  });

  it("the CLI passes once the leaks are gone and works without a local config", () => {
    writeFileSync(join(dir, "tracked.md"), "ok\nuser <camera-account>\n");
    writeFileSync(join(dir, "untracked.md"), "router <router>\n");
    rmSync(join(dir, "config/cameras.local.yaml"));
    const script = fileURLToPath(new URL("./check-private.mjs", import.meta.url));
    const res = spawnSync(process.execPath, [script, "--root", dir], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /no local config/);
  });
});
