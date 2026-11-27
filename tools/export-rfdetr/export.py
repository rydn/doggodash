"""Export RF-DETR Nano and Small (Apache-2.0, COCO-pretrained) to ONNX for DoggoDash.

Offline tooling only. Run from the repo root:

    uv run --project tools/export-rfdetr python tools/export-rfdetr/export.py

Writes models/rfdetr-n.onnx and models/rfdetr-s.onnx (static batch 1, native square resolution,
opset 17) and prints the sha256, size and I/O spec of each, for models/MODELS.md. The .onnx files
are gitignored.

Two weight sources:
- ``hf`` (default): Roboflow's official Hugging Face repos (Roboflow/rf-detr-{nano,small},
  Apache-2.0) loaded with transformers' RfDetrForObjectDetection, pinned to a commit.
- ``rfdetr``: the Roboflow ``rfdetr`` package's own exporter, which downloads the ``.pth``
  checkpoints from repo.roboflow.com. On 2026-11-27 that host served a TLS certificate whose
  notBefore was 2026-11-28, so downloads failed verification; use this source once it is fixed.

Both produce the same contract: input ``input`` [1,3,R,R] float32 RGB, /255 then ImageNet mean/std,
stretched (no letterbox); outputs ``dets`` [1,300,4] (cx,cy,w,h normalised 0..1) and ``labels``
[1,300,91] (raw logits; sigmoid, index = COCO category id, 18 = dog).
"""

from __future__ import annotations

import argparse
import hashlib
import tempfile
from dataclasses import dataclass
from pathlib import Path

import onnx
import torch


@dataclass(frozen=True)
class Variant:
    hf_repo: str
    hf_revision: str
    resolution: int


VARIANTS = {
    "n": Variant("Roboflow/rf-detr-nano", "9f201577d9415f0378084748d27e68586e6b3600", 384),
    "s": Variant("Roboflow/rf-detr-small", "3bdc465063270f99769da5a1b4c00c68bd2d439d", 512),
}
OPSET = 17


class _Detector(torch.nn.Module):
    """Wraps the transformers model so the graph returns (dets, labels) like rfdetr's exporter."""

    def __init__(self, model: torch.nn.Module) -> None:
        super().__init__()
        self.model = model

    def forward(self, pixel_values: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
        out = self.model(pixel_values=pixel_values)
        return out.pred_boxes, out.logits


def _bake_position_embeddings(model: torch.nn.Module, dummy: torch.Tensor) -> None:
    """Freeze the backbone's interpolated position embeddings for the static export resolution.

    transformers re-interpolates them with antialiased bicubic resize whenever it traces, and
    ONNX has no such op. The input size is fixed, so the result is a constant: compute it once
    eagerly and return it as is while tracing (the same thing rfdetr's own export mode does).
    """
    modules = [m for m in model.modules() if hasattr(m, "interpolate_pos_encoding")]
    if not modules:
        raise RuntimeError("no position-embedding module found; transformers layout changed?")
    cache: dict[int, torch.Tensor] = {}
    for module in modules:
        original = module.interpolate_pos_encoding

        def frozen(embeddings, height, width, _m=module, _orig=original):  # noqa: ANN001, ANN202
            key = id(_m)
            if key not in cache:
                cache[key] = _orig(embeddings, height, width).detach()
            return cache[key]

        module.interpolate_pos_encoding = frozen
    with torch.no_grad():
        model(pixel_values=dummy)  # eager pass fills the cache at the export resolution


def export_hf(name: str, variant: Variant, target: Path) -> None:
    from transformers import RfDetrForObjectDetection

    model = RfDetrForObjectDetection.from_pretrained(variant.hf_repo, revision=variant.hf_revision)
    model.eval()
    dummy = torch.zeros(1, 3, variant.resolution, variant.resolution)
    _bake_position_embeddings(model, dummy)
    with torch.no_grad():
        torch.onnx.export(
            _Detector(model),
            (dummy,),
            str(target),
            input_names=["input"],
            output_names=["dets", "labels"],
            opset_version=OPSET,
            dynamo=False,
            do_constant_folding=True,
        )
    print(f"rfdetr-{name}: https://huggingface.co/{variant.hf_repo} @ {variant.hf_revision}")


def export_rfdetr(name: str, target: Path) -> None:
    from rfdetr import RFDETRNano, RFDETRSmall

    cls = {"n": RFDETRNano, "s": RFDETRSmall}[name]
    with tempfile.TemporaryDirectory() as tmp:
        produced = cls().export(output_dir=tmp, opset_version=OPSET, batch_size=1, verbose=False)
        onnx.save(onnx.load(str(produced)), str(target))
    print(f"rfdetr-{name}: rfdetr package {cls.__module__} pretrained COCO weights")


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def describe(path: Path) -> str:
    model = onnx.load(str(path))

    def dims(value_info: onnx.ValueInfoProto) -> list[int | str]:
        return [d.dim_value or d.dim_param for d in value_info.type.tensor_type.shape.dim]

    ins = ", ".join(f"{i.name}{dims(i)}" for i in model.graph.input)
    outs = ", ".join(f"{o.name}{dims(o)}" for o in model.graph.output)
    opset = model.opset_import[0].version
    return f"inputs: {ins}; outputs: {outs}; opset {opset}; {len(model.graph.node)} nodes"


def main() -> None:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--out", type=Path, default=Path("models"), help="output directory")
    parser.add_argument("--variant", choices=sorted(VARIANTS), action="append")
    parser.add_argument("--source", choices=["hf", "rfdetr"], default="hf")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    for name in args.variant or sorted(VARIANTS):
        target = args.out / f"rfdetr-{name}.onnx"
        if args.source == "hf":
            export_hf(name, VARIANTS[name], target)
        else:
            export_rfdetr(name, target)
        print(f"  file: {target}")
        print(f"  {describe(target)}")
        print(f"  size: {target.stat().st_size / 1e6:.1f} MB")
        print(f"  sha256: {sha256(target)}")


if __name__ == "__main__":
    main()
