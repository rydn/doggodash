# inference-bench (phase 0.7 spike)

**Question:** can RF-DETR N or S run through the Rust `ort` crate (ONNX Runtime) fast and
cheaply enough on Apple Silicon for 2 cameras x 5 detection fps, and is CoreML worth it over the
CPU execution provider? Results and the decision are in [results.md](results.md).

## Prerequisites

- The models: `uv run --project tools/export-rfdetr python tools/export-rfdetr/export.py`
  (see `models/MODELS.md`).
- Rust toolchain from `rust-toolchain.toml`. The `ort` build downloads a prebuilt ONNX Runtime
  (with CoreML on macOS) the first time.
- Network for the test photo on the first run (public domain, downloaded to `out/dog.jpg`,
  not committed).

## Run

```sh
spikes/inference-bench/run-all.sh                 # full matrix, ~15 min on an M4 Pro
spikes/inference-bench/run-all.sh --duration 10   # quicker pass
```

One run by hand:

```sh
cargo run --release -p inference-bench -- --model models/rfdetr-n.onnx \
  --image spikes/inference-bench/out/dog.jpg --ep coreml --coreml-units all
```

Flags: `--ep cpu|coreml`, `--coreml-format mlprogram|neuralnetwork`,
`--coreml-units all|cpu-gpu|cpu-ane|cpu`, `--threads N` (ORT intra-op threads, 0 = default),
`--warmup 20`, `--iters 300`, `--streams 2 --fps 5 --duration 60` (sustained phase; 0 skips it),
`--image <file>` (omit for a grey frame, which skips the dog check), `--out-dir`, `--verbose-ort`.

Each run prints a summary and writes `out/<unix-time>-<model>-<variant>.json` with host info,
CoreML registration status and coverage, session-create time, burst latency percentiles,
throughput and CPU%, the sustained-load result (deadline misses, latency, CPU%), peak RSS and the
top detection. It exits non-zero if a dog photo was given and no dog was detected, which guards
the pre/post-processing.

## How things are measured

- CPU% is user+sys time of the process (getrusage) over wall time, as a percentage of one core.
  Work CoreML sends to the GPU or the Neural Engine does not show up in it.
- CoreML coverage comes from ONNX Runtime's own log line
  `CoreMLExecutionProvider::GetCapability, number of partitions supported by CoreML: ...`,
  captured through a session logger.
- The sustained phase runs one session at `streams x fps` Hz on a fixed schedule; a deadline
  miss is an inference that finishes after the next frame was due.
- `ort` 2.0.0-rc.15 sets `AutoDevicePolicy::MaxEfficiency` on every session by default, which on
  macOS silently adds the CoreML EP (NeuralNetwork format). The bench sets `PreferCPU` so the CPU
  rows really are CPU-only; explicitly registered CoreML still applies.
