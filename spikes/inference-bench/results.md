# inference-bench results (phase 0.7)

- **Date:** 2026-11-27
- **Machine:** MacBook Pro, Apple M4 Pro, macOS 26.5.1 (dev machine, **not** the target Mac
  mini; re-run there before phase 2 sizing is final). Mains power, otherwise idle (load ~2.3, no
  other heavy process during the runs).
- **Software:** rustc 1.99.1, `ort` =2.0.0-rc.15 (prebuilt ONNX Runtime from
  `download-binaries`, CoreML EP included), models exported by `tools/export-rfdetr` (torch
  2.15.0, transformers 5.25.1, opset 17), git `9597aa0` + uncommitted phase 0 tree.
- **Command:** `spikes/inference-bench/run-all.sh` (defaults: 20 warm-up, 300 timed burst
  inferences, then 2 streams x 5 fps = 10 Hz paced for 60 s, batch 1, test image = public-domain
  golden retriever photo). Raw JSON: `spikes/inference-bench/out/<unix-time>-<variant>.json` (gitignored, one file per run,
  never overwritten). The tables below come from the 8 MLProgram/CPU files with unix times
  1795784929 to 1795785577 (the full run's console output is in `out/run-all.txt`). Per-node
  "not on CoreML" reasons are not recorded; run with `--verbose-ort` to see ORT's own log.

## Sanity check

Every one of the 8 runs detected the dog: top detection class 18 (dog), score 0.974 (0.969 / 0.970
on CPU+ANE, where CoreML runs in fp16), box covering the dog (`top_detection` and `dog_found` in
each JSON; the run fails if no dog is found). That the Rust pre/post-processing matches the
model contract in `models/MODELS.md` is only supported by this detection result; no separate
Python onnxruntime cross-check exists in this repo.

## CoreML registration and coverage

- CoreML EP registration (`error_on_failure`) **succeeded** for every MLProgram variant.
- **NeuralNetwork format fails** (`Espresso exception: "Invalid argument": generic_general_slice:
  Invalid values in end_ids` at session creation). `run-all.sh` now runs this variant for both models
  and the failure is saved in the JSON (`session_created: false`, `ep_error`). Both models were
  re-run after that change and fail with the same message. Use MLProgram only.
- Coverage (from ORT's `GetCapability` log, after graph optimisation):

| Model | Nodes on CoreML / total | Partitions | Not on CoreML |
| --- | --- | --- | --- |
| N (384) | 800 / 844 (94.8 %) | 9 | 44 nodes (counts from the JSON `coverage`). Likely cause, an inference and not captured per node: 6-D reshapes of the windowed backbone attention and deformable cross-attention, since the CoreML EP caps tensor rank at 5 |
| S (512) | 869 / 922 (94.3 %) | 11 | 53 nodes, probably the same causes (not captured) |

The CPU EP fallback for those nodes means each inference does about 9 to 11 CoreML/CPU hand-offs.

## Burst: 300 back-to-back inferences

CPU% is process user+sys time over wall time (100 % = one core). GPU and ANE work are not in it.

| Model | EP / compute units | p50 ms | p95 ms | p99 ms | Throughput inf/s | CPU % |
| --- | --- | --- | --- | --- | --- | --- |
| N | CPU EP | 34.10 | 34.50 | 36.08 | 29.3 | 426 |
| N | CoreML ALL | **15.97** | 16.71 | 16.98 | **62.3** | 47 |
| N | CoreML CPU+GPU | 15.91 | 16.80 | 17.40 | 62.2 | 48 |
| N | CoreML CPU+ANE | 31.24 | 33.34 | 36.63 | 31.8 | 177 |
| S | CPU EP | 64.71 | 68.20 | 68.47 | 15.3 | 422 |
| S | CoreML ALL | **25.16** | 26.07 | 26.55 | **39.5** | 38 |
| S | CoreML CPU+GPU | 24.82 | 25.39 | 25.57 | 40.2 | 36 |
| S | CoreML CPU+ANE | 52.31 | 53.71 | 54.26 | 19.1 | 214 |

## Sustained target load: 2 cameras x 5 fps = 10 Hz for 60 s (600 inferences)

| Model | EP / compute units | Deadline misses | p50 ms | p95 ms | p99 ms | CPU % |
| --- | --- | --- | --- | --- | --- | --- |
| N | CPU EP | 0 | 38.48 | 39.54 | 39.8 | 162.9 |
| N | CoreML ALL | 0 | 32.24 | 40.97 | 43.6 | **17.7** |
| N | CoreML CPU+GPU | 0 | 32.06 | 40.82 | 44.6 | 17.6 |
| N | CoreML CPU+ANE | 0 | 35.53 | 37.84 | 38.3 | 64.7 |
| S | CPU EP | 0 | 65.23 | 65.88 | 69.4 | 280.4 |
| S | CoreML ALL | 0 | 46.22 | 54.96 | 60.3 | **25.6** |
| S | CoreML CPU+GPU | 0 | 49.52 | 55.67 | 56.9 | 27.5 |
| S | CoreML CPU+ANE | **46** | 53.67 | 80.92 | 135.7 | 121.0 |

At 10 Hz the GPU idles between frames and clocks down, so paced latency on CoreML ALL/GPU is about
2x the burst latency (N: 16 ms burst to 32 ms paced). It still leaves more than 60 ms of the
100 ms budget free.

## Start-up and memory cost

| Model | EP / compute units | Session create | First inference | Peak RSS |
| --- | --- | --- | --- | --- |
| N | CPU EP | 0.1 s | 40 ms | 248 MB |
| N | CoreML ALL | 31.1 s | 116 ms | 1981 MB |
| N | CoreML CPU+GPU | 22.9 s | 118 ms | 2016 MB |
| N | CoreML CPU+ANE | 20.0 s | 46 ms | 2006 MB |
| S | CPU EP | 0.1 s | 73 ms | 377 MB |
| S | CoreML ALL | 33.6 s | 511 ms | 2035 MB |
| S | CoreML CPU+GPU | 24.4 s | 125 ms | 1999 MB |
| S | CoreML CPU+ANE | 20.9 s | 67 ms | 2041 MB |

CoreML compiles the model on every session creation (no model cache configured), which costs
20 to 34 s and about 2 GB peak RSS. Steady-state RSS was not measured separately.

## Decision

1. **Model: RF-DETR N** for phase 2. It meets the 2 x 5 fps target with 0 misses on every
   backend. Its 384x384 input is close to the resolution of the substream it will run on (the
   cameras' `stream2` is H.264 640x360 @ 25 fps; we sample 5 of the 25 fps per camera), so S's
   512 px input would mostly upsample the substream rather than add real detail. S
   also fits on CoreML (25 ms, 26 % CPU) and stays the upgrade path if N's recall on real garden
   footage turns out too low. Decide that with phase 1 recordings, not with this synthetic run.
2. **Backend: CoreML EP, MLProgram, `ComputeUnits::All`** (CPU+GPU gives the same result; ALL
   leaves the choice to CoreML). It cuts sustained CPU from 163 % to 18 % for N (9x), which
   matters on a 24/7 box that also runs go2rtc, ffmpeg recording and Node.
3. **Do not use CPU+ANE.** On this model it is slower than the CPU EP and uses more CPU than ALL
   (probably because ops the ANE rejects fall back to the CPU, which we did not confirm), and S
   misses 46 of 600 deadlines.
4. **Keep the CPU EP as the fallback** when CoreML registration or compilation fails. N on CPU
   still meets the target (0 misses, 163 % CPU). Register CoreML with `error_on_failure` and
   retry on CPU, logging which one is active.
5. **Required in dd-vision:** call `with_auto_device(AutoDevicePolicy::PreferCPU)` on every
   `ort` session. rc.15 defaults to `MaxEfficiency`, which on macOS silently adds CoreML in
   NeuralNetwork format, and that fails to compile RF-DETR (so the "CPU" path breaks without
   it). The `download-binaries` feature also needs `tls-rustls` (added to the workspace `ort`
   features).

## Open items

- Re-run `run-all.sh` on the Mac mini (target hardware, likely a base M4 with fewer GPU cores).
- Try `CoreML::with_model_cache_dir` to avoid the 20 to 34 s compile and the 2 GB spike on every
  daemon start. Not tested here.
- Measure steady-state RSS and GPU/ANE power (`powermetrics`) under the 10 Hz load. CPU% leaves
  out accelerator time.
- Resize policy: the contract stretches 16:9 to 1:1. Compare letterbox against stretch on real
  footage before phase 2 freezes preprocessing.
- The exporter uses Roboflow's Hugging Face weights because repo.roboflow.com had an invalid TLS
  certificate on 2026-11-27. Optionally cross-check against `--source rfdetr` once it is fixed.
