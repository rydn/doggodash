#!/usr/bin/env bash
# Runs the full 0.7 matrix: RF-DETR N and S x (CPU, CoreML MLProgram on ALL / CPU+GPU / CPU+ANE)
# plus a CoreML NeuralNetwork run that is expected to fail (its failure is recorded in the report).
# Run from the repo root after tools/export-rfdetr has written models/rfdetr-{n,s}.onnx.
# Extra arguments are passed to every run (e.g. --duration 10 for a quick pass).
set -euo pipefail

out=spikes/inference-bench/out
image="$out/dog.jpg"
mkdir -p "$out"
if [[ ! -f "$image" ]]; then
  # Public domain photo (Wikimedia Commons, "Golden Retriever Dukedestiny01 drvd.jpg"); not committed.
  curl -sSfL -A "doggodash-inference-bench/0.1" -o "$image" \
    "https://upload.wikimedia.org/wikipedia/commons/b/bd/Golden_Retriever_Dukedestiny01_drvd.jpg"
fi

cargo build --release --locked -p inference-bench
bench=target/release/inference-bench

for model in n s; do
  onnx="models/rfdetr-$model.onnx"
  "$bench" --model "$onnx" --image "$image" --ep cpu "$@"
  for units in all cpu-gpu cpu-ane; do
    "$bench" --model "$onnx" --image "$image" --ep coreml --coreml-format mlprogram \
      --coreml-units "$units" "$@"
  done
  # Documented to fail at session creation (Espresso "end_ids"); the failure is recorded in the
  # JSON report (session_created=false, ep_error). Allowed to fail so the matrix continues.
  "$bench" --model "$onnx" --image "$image" --ep coreml --coreml-format neuralnetwork \
    --coreml-units all "$@" || echo "neuralnetwork variant failed as expected"
done
