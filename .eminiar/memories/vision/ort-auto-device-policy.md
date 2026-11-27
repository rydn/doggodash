---
name: vision/ort-auto-device-policy
kind: constraint
tags: []
related: [file:spikes/inference-bench/src/main.rs, file:Cargo.toml]
created: 2026-11-27T13:08:40.847Z
updated: 2026-11-27T13:08:40.847Z
---

ort 2.0.0-rc.15 sets AutoDevicePolicy::MaxEfficiency on every SessionBuilder by default (session/builder/mod.rs), which on macOS silently registers the CoreML EP in NeuralNetwork format even when no EP is requested. RF-DETR fails to compile in that format ("Espresso exception: generic_general_slice: Invalid values in end_ids"). Every DoggoDash ort session must call .with_auto_device(AutoDevicePolicy::PreferCPU) and then register the EP it wants explicitly (CoreML with ModelFormat::MLProgram, error_on_failure()). Also: ort's download-binaries feature needs a TLS feature (tls-rustls) or ort-sys fails to build. Found in phase 0.7 (spikes/inference-bench).
