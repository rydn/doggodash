#!/usr/bin/env node
// Privacy guard for this public repo: fails when a file that git would commit carries
// home-network or camera details (private IPv4 addresses, MAC addresses, exact firmware
// builds, Google API keys, or any host/username/password from the gitignored
// config/cameras.local.yaml).
// It prints only file:line and the rule name, never the matched text. It also refuses files that
// must never be committed by their path: model weights (ONNX, GGUF, PyTorch, safetensors, npz),
// the llama.cpp server, heads trained on the user's labels, behaviour exports and Python caches.
//
// Usage: node scripts/check-private.mjs [--root <dir>] [--config <path>]

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 2 * 1024 * 1024;
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
// Not preceded by a digit or dot, not followed by a dot plus digit or another digit.
const ipv4 = (prefix) =>
  new RegExp(
    `(?<![\\d.])${prefix}(?:\\.${OCTET}){${4 - prefix.split("\\.").length}}(?![\\d]|\\.\\d)`,
  );

/**
 * Pinned version numbers that look like a 10.x address: the NVIDIA cuRAND wheel tools/fetch-cuda
 * fetches (models/MODELS.md). Exact strings only, so a real address is still caught.
 */
const VERSION_LOOKALIKES = new Set(["10.3.10.19"]);

/** Pattern rules applied to every line. */
export const RULES = [
  { name: "private-ipv4-192.168", re: ipv4("192\\.168") },
  { name: "private-ipv4-10", re: ipv4("10"), allow: (m) => VERSION_LOOKALIKES.has(m) },
  { name: "private-ipv4-172.16-31", re: ipv4("172\\.(?:1[6-9]|2\\d|3[01])") },
  {
    name: "mac-address",
    re: /(?<![0-9a-f:-])[0-9a-f]{2}([:-])[0-9a-f]{2}(?:\1[0-9a-f]{2}){4}(?![0-9a-f:-])/i,
    // All-zero, broadcast and the RFC 7042 documentation range are fine.
    allow: (m) => /^(?:00[:-]){5}00$|^(?:ff[:-]){5}ff$|^00[:-]00[:-]5e[:-]00[:-]53[:-]/i.test(m),
  },
  { name: "firmware-build", re: /\bBuild \d{6}\b/ },
  // A Google API key (the Gemini caption provider's key lives only in <data_dir>/secrets).
  { name: "google-api-key", re: /(?<![0-9A-Za-z_-])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/ },
];

/**
 * Path rules: files git would commit that must never be in this public repo, whatever their
 * content. Committed fixtures (synthetic, seeded) live under crates/ and stay allowed.
 */
export const PATH_RULES = [
  { name: "model-weights", re: /\.(?:onnx|gguf|pt|pth|safetensors|npz|mlmodel|mlpackage)$/i },
  { name: "llama-server-binary", re: /(?:^|\/)llama-server$/ },
  { name: "vlm-model-dir", re: /^models\/vlm\// },
  // Heads trained on the user's own labels (bark, posture, behaviour).
  { name: "trained-head", re: /^models\/(?:bark|posture|behaviour)-head[^/]*\.json$/ },
  { name: "behaviour-export", re: /(?:^|\/)windows\.jsonl$/ },
  { name: "exports-dir", re: /(?:^|\/)exports\// },
  { name: "python-cache", re: /(?:^|\/)__pycache__\/|\.py[co]$/ },
];

/** The path rule names a file path breaks (repo-relative, forward slashes). */
export function scanPath(file) {
  return PATH_RULES.filter((rule) => rule.re.test(file)).map((rule) => rule.name);
}

/**
 * Collects the host, username, password and cloud password hash values from a cameras
 * config text. A tiny line parser, so the guard needs no YAML dependency.
 */
export function secretsFromConfig(text) {
  const out = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:-\s*)?(host|username|password|cloud_password_hash)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    const q = /^(["'])(.*)\1/.exec(v);
    if (q) v = q[2];
    else v = v.replace(/\s+#.*$/, "").trim();
    if (v.length >= 4) out.add(v);
  }
  return [...out];
}

/** Returns [{ line, rule }] for one file's text; never the matched value. */
export function scanText(text, secrets = []) {
  const hits = [];
  const lowered = secrets.map((s) => s.toLowerCase());
  text.split(/\r?\n/).forEach((line, i) => {
    for (const rule of RULES) {
      const re = new RegExp(rule.re.source, `${rule.re.flags.replace("g", "")}g`);
      for (const m of line.matchAll(re)) {
        if (rule.allow?.(m[0])) continue;
        hits.push({ line: i + 1, rule: rule.name });
        break;
      }
    }
    const low = line.toLowerCase();
    if (lowered.some((s) => low.includes(s)))
      hits.push({ line: i + 1, rule: "local-camera-config-value" });
  });
  return hits;
}

/** Files git would commit: tracked, staged, and untracked but not ignored. */
export function candidateFiles(root) {
  const list = (args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\0")
      .filter(Boolean);
  const files = new Set([
    ...list(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
    ...list(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]),
  ]);
  return [...files].sort();
}

function readTextFile(path) {
  if (!existsSync(path)) return null;
  const st = statSync(path);
  if (!st.isFile() || st.size > MAX_BYTES) return null;
  const buf = readFileSync(path);
  if (buf.includes(0)) return null; // binary
  return buf.toString("utf8");
}

export function run({ root, configPath }) {
  const secrets = existsSync(configPath) ? secretsFromConfig(readFileSync(configPath, "utf8")) : [];
  const findings = [];
  for (const file of candidateFiles(root)) {
    for (const rule of scanPath(file)) findings.push({ file, line: 0, rule });
    const text = readTextFile(join(root, file));
    if (text === null) continue;
    for (const h of scanText(text, secrets)) findings.push({ file, ...h });
  }
  return { findings, secretsChecked: secrets.length };
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const root = resolve(arg("--root") ?? process.cwd());
  const configPath = resolve(root, arg("--config") ?? "config/cameras.local.yaml");
  const { findings, secretsChecked } = run({ root, configPath });
  for (const f of findings) {
    console.error(f.line > 0 ? `${f.file}:${f.line} ${f.rule}` : `${f.file} ${f.rule}`);
  }
  if (findings.length > 0) {
    console.error(
      `check-private: ${findings.length} finding(s). Use placeholders such as <garden-1-host>, ` +
        "<router>, <camera-account>; real values belong in config/cameras.local.yaml. Model " +
        "files, trained heads and exports stay out of git (see .gitignore and models/MODELS.md).",
    );
    return 1;
  }
  console.log(
    `check-private: ok (${secretsChecked} local config value(s) checked${secretsChecked ? "" : ", no local config"})`,
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
