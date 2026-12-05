"""Export the pinned LiveAction SPAN ONNX constants to lossless HWIO float32."""

import argparse
import hashlib
import json
from pathlib import Path
import struct

import numpy as np
import onnx
from onnx import numpy_helper


SOURCE_SHA256 = "bfa72f3c6347076aed140d0836cee30c27ea434c047beeaf9466469483836ecc"
SOURCE_URL = "https://raw.githubusercontent.com/jcj83429/upscaling/main/2xLiveActionV1_SPAN/2xLiveActionV1_SPAN_490000.onnx"


def export(source: Path, destination: Path) -> None:
    source_bytes = source.read_bytes()
    if hashlib.sha256(source_bytes).hexdigest() != SOURCE_SHA256:
        raise ValueError("Input is not the pinned 2xLiveActionV1_SPAN_490000.onnx")
    model = onnx.load_from_string(source_bytes)
    onnx.checker.check_model(model)
    constants = {node.output[0]: numpy_helper.to_array(node.attribute[0].t)
                 for node in model.graph.node if node.op_type == "Constant"}
    convolutions = [node for node in model.graph.node if node.op_type == "Conv"]
    if len(convolutions) != 22:
        raise ValueError("Unexpected convolution count")
    tensors = []
    layers = []
    offset = 0
    for index, node in enumerate(convolutions):
        weights, bias = (constants[name] for name in node.input[1:])
        output_channels, input_channels, kh, kw = weights.shape
        expected = (48, 3, 3, 3) if index == 0 else (48, 192, 1, 1) if index == 20 else (12, 48, 3, 3) if index == 21 else (48, 48, 3, 3)
        if weights.shape != expected or bias.shape != (output_channels,):
            raise ValueError(f"Unexpected tensor shape at convolution {index}")
        attributes = {a.name: onnx.helper.get_attribute_value(a) for a in node.attribute}
        if attributes != {"dilations": [1, 1], "group": 1, "kernel_shape": [kh, kw],
                          "pads": [kh // 2] * 4, "strides": [1, 1]}:
            raise ValueError(f"Unexpected convolution attributes at {index}")
        # K-major, four adjacent output channels form a vector in the compute kernel.
        packed = np.ascontiguousarray(weights.transpose(2, 3, 1, 0), dtype="<f4").ravel()
        layers.append({"index": index, "inputChannels": input_channels, "outputChannels": output_channels,
                       "kernel": kh, "weightsOffset": offset, "biasOffset": offset + packed.size,
                       "activation": "attention" if 0 < index <= 18 and index % 3 == 0
                       else "silu" if 0 < index <= 18 else "linear",
                       "residual": index - 3 if 0 < index <= 18 and index % 3 == 0 else -1})
        tensors.extend([packed, np.asarray(bias, dtype="<f4")])
        offset += packed.size + bias.size
    # SPN1, version, layer count, number of float32 scalars. Offsets exclude this header.
    binary = struct.pack("<4sIII", b"SPN1", 1, len(layers), offset) + b"".join(t.tobytes() for t in tensors)
    manifest = {"model": "2xLiveActionV1_SPAN_490000", "format": "SPN1-HWIO-F32LE", "version": 1,
                "sourceUrl": SOURCE_URL, "sourceSha256": SOURCE_SHA256,
                "sha256": hashlib.sha256(binary).hexdigest(), "bytes": len(binary),
                "parameters": offset, "channels": 48, "scale": 2,
                "concat": [0, 19, 3, 16], "depthToSpace": "CRD", "clip": [0, 1], "layers": layers}
    destination.mkdir(parents=True, exist_ok=True)
    (destination / "live-action-span.bin").write_bytes(binary)
    (destination / "live-action-span.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"bytes": len(binary), "parameters": offset, "sha256": manifest["sha256"]}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("onnx", type=Path)
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "src/media/upscale/models")
    arguments = parser.parse_args()
    export(arguments.onnx, arguments.output)
