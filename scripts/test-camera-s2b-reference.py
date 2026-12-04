"""Generate exact RGB float32 ONNX references, without changing the model."""

import argparse
import hashlib
import json
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from PIL import Image


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--input", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    options = ort.SessionOptions()
    options.intra_op_num_threads = 8
    options.inter_op_num_threads = 1
    model = ort.InferenceSession(str(args.model), sess_options=options, providers=["CPUExecutionProvider"])
    original = np.asarray(Image.open(args.input).convert("RGB"), dtype=np.float32) / 255
    rng = np.random.default_rng(20261101)
    inputs = {"camera": original, "random": rng.random((19, 23, 3), dtype=np.float32)}
    impulse = np.zeros((17, 21, 3), dtype=np.float32)
    impulse[0, 0] = [1, 0, 0]
    impulse[-1, -1] = [0, 1, 0]
    impulse[8, 10] = [0, 0, 1]
    inputs["impulse"] = impulse
    report = {"modelSha256": hashlib.sha256(args.model.read_bytes()).hexdigest(), "onnxruntime": ort.__version__, "cases": []}
    for name, image in inputs.items():
        started = time.perf_counter()
        tensor = image.transpose(2, 0, 1)[None].copy()
        output = model.run(None, {model.get_inputs()[0].name: tensor})[0][0].transpose(1, 2, 0).copy()
        image.astype("<f4").tofile(args.output / f"{name}-input.f32")
        output.astype("<f4").tofile(args.output / f"{name}-reference.f32")
        report["cases"].append({"name": name, "width": image.shape[1], "height": image.shape[0], "milliseconds": (time.perf_counter() - started) * 1000})
    (args.output / "reference.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
