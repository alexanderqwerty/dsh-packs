#!/usr/bin/env python3
"""RVM MobileNetV3 matting worker for the dsh-video bundle.

Modes
-----
preflight --weights PATH
    Load the model with CUDAExecutionProvider first, print one JSON object,
    exit 0. Any CPU-only / no-CUDA situation exits 2 with a JSON refusal.

run --request PATH
    Run RVM over one or more source segments, write 8-bit PNG alpha masks and
    provenance.json. Progress is printed as JSON lines on stdout.

The worker never writes outside request.out_dir and refuses CPU-only work.
It is called by lib/core/matte.js through the bundle's job runner.
"""
import argparse
import hashlib
import json
import os
import signal
import subprocess
import sys
import threading
import time
from itertools import chain
from pathlib import Path

_STOP = False


def _on_term(signum, frame):  # pragma: no cover - signal path
    global _STOP
    _STOP = True


signal.signal(signal.SIGTERM, _on_term)
signal.signal(signal.SIGINT, _on_term)


class Failure(Exception):
    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details or {}


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def sha256_file(path, chunk=1 << 20):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(chunk), b""):
            h.update(block)
    return h.hexdigest()


def packages():
    import importlib.metadata as md
    names = (
        "onnxruntime-gpu", "nvidia-cudnn-cu12", "nvidia-cublas-cu12",
        "nvidia-cuda-runtime-cu12", "nvidia-cufft-cu12", "nvidia-curand-cu12",
        "nvidia-cuda-nvrtc-cu12", "numpy", "opencv-python-headless", "onnx",
    )
    out = {}
    for name in names:
        try:
            out[name] = md.version(name)
        except Exception:
            out[name] = None
    return out


def gpu_info():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.total,memory.used,driver_version,compute_cap",
             "--format=csv,noheader,nounits", "-i", "0"],
            text=True, timeout=10,
        ).strip()
        p = [x.strip() for x in out.split(",")]
        return {
            "name": p[0], "memory_total_mib": int(p[1]), "memory_used_mib": int(p[2]),
            "driver": p[3], "compute_cap": p[4],
        }
    except Exception as error:  # pragma: no cover - depends on host
        return {"error": str(error)}


def gpu_memory_used():
    try:
        return int(subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits", "-i", "0"],
            text=True, timeout=5,
        ).strip())
    except Exception:
        return None


class VramSampler(threading.Thread):
    def __init__(self, interval=0.5):
        super().__init__(daemon=True)
        self.interval = interval
        self.stop_evt = threading.Event()
        self.samples = []

    def run(self):
        while not self.stop_evt.is_set():
            value = gpu_memory_used()
            if value is not None:
                self.samples.append(value)
            self.stop_evt.wait(self.interval)

    def stop(self):
        self.stop_evt.set()
        self.join(timeout=5)
        return max(self.samples) if self.samples else None


def make_session(weights, device="cuda"):
    if device != "cuda":
        raise Failure("CPU_FORBIDDEN", "media.matte требует GPU; CPU-only запуск запрещён", {"device": device})
    import onnxruntime as ort
    available = ort.get_available_providers()
    if "CUDAExecutionProvider" not in available:
        raise Failure("CUDA_REQUIRED", "CUDAExecutionProvider недоступен", {"available_providers": available})
    try:
        ort.preload_dlls(directory="")
    except Exception as error:  # pragma: no cover - depends on host
        print(f"preload_dlls warning: {error}", file=sys.stderr, flush=True)
    options = ort.SessionOptions()
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.intra_op_num_threads = 4
    options.inter_op_num_threads = 1
    providers = [
        ("CUDAExecutionProvider", {
            "device_id": "0",
            "gpu_mem_limit": str(2 * 1024 * 1024 * 1024),
            "arena_extend_strategy": "kSameAsRequested",
        }),
        "CPUExecutionProvider",
    ]
    session = ort.InferenceSession(str(weights), sess_options=options, providers=providers)
    active = session.get_providers()
    if not active or active[0] != "CUDAExecutionProvider":
        raise Failure("CUDA_REQUIRED", "CUDAExecutionProvider не первый активный провайдер",
                      {"available_providers": available, "session_providers": active})
    return session, available, active


def preflight(weights):
    import onnxruntime as ort
    weight_path = Path(weights)
    if not weight_path.is_file():
        raise Failure("WEIGHTS_NOT_FOUND", f"веса не найдены: {weight_path}")
    session, available, active = make_session(weight_path, "cuda")
    del session
    return {
        "ok": True,
        "provider": active[0],
        "session_providers": active,
        "available_providers": available,
        "onnxruntime": ort.__version__,
        "weights": str(weight_path),
        "weights_sha256": sha256_file(weight_path),
        "weights_bytes": weight_path.stat().st_size,
        "python": sys.version.split()[0],
        "gpu": gpu_info(),
        "packages": packages(),
    }


def read_exact(stream, size):
    buf = bytearray()
    while len(buf) < size:
        chunk = stream.read(size - len(buf))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)


def frame_reader(source, start_s, count, crop, out_w, out_h):
    x, y, w, h = crop
    frame_bytes = out_w * out_h * 3
    vf = f"crop={w}:{h}:{x}:{y},scale={out_w}:{out_h}:flags=lanczos,format=rgb24"
    cmd = ["ffmpeg", "-hide_banner", "-v", "error", "-nostdin",
           "-ss", f"{float(start_s):.6f}", "-i", str(source),
           "-frames:v", str(int(count)), "-vf", vf,
           "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=frame_bytes * 4)
    produced = 0
    stderr = ""
    try:
        while produced < int(count):
            if _STOP:
                raise Failure("CANCELLED", "прогон отменён")
            buf = read_exact(proc.stdout, frame_bytes)
            if len(buf) < frame_bytes:
                break
            produced += 1
            yield buf
    finally:
        try:
            proc.stdout.close()
        except Exception:
            pass
        if proc.poll() is None:
            proc.kill()
        stderr = proc.stderr.read().decode("utf-8", "replace") if proc.stderr else ""
        try:
            proc.stderr.close()
        except Exception:
            pass
        proc.wait()
    if produced < int(count):
        raise Failure(
            "SOURCE_FRAMES",
            f"ffmpeg отдал {produced} из {count} кадров: {stderr.strip()[-500:]}",
            {"produced": produced, "requested": int(count)},
        )


def infer(session, io, outputs, frame, out_w, out_h, rec, ratio_ort):
    import numpy as np
    started = time.perf_counter()
    src = np.frombuffer(frame, dtype=np.uint8).reshape(out_h, out_w, 3)
    tensor = np.ascontiguousarray(src.transpose(2, 0, 1)[None].astype(np.float32) / 255.0)
    io.bind_cpu_input("src", tensor)
    for name, value in zip(("r1i", "r2i", "r3i", "r4i"), rec):
        io.bind_ortvalue_input(name, value)
    io.bind_ortvalue_input("downsample_ratio", ratio_ort)
    session.run_with_iobinding(io)
    values = dict(zip(outputs, io.get_outputs()))
    alpha = values["pha"].numpy()[0, 0]
    infer_s = time.perf_counter() - started
    rec_out = [values[name] for name in ("r1o", "r2o", "r3o", "r4o")]
    return alpha, rec_out, infer_s


def run(request_path):
    import cv2
    import numpy as np
    import onnxruntime as ort

    request = json.loads(Path(request_path).read_text())
    if request.get("schema") != 1:
        raise Failure("REQUEST_SCHEMA", "request.schema должен быть 1")
    if request.get("device", "cuda") != "cuda":
        raise Failure("CPU_FORBIDDEN", "media.matte требует GPU; CPU-only запуск запрещён",
                      {"device": request.get("device")})

    source = Path(request["source"])
    weights = Path(request["weights"])
    out_dir = Path(request["out_dir"]).resolve()
    masks_dir = Path(request["masks_dir"]).resolve()
    out_w, out_h = [int(v) for v in request["out_size"]]
    ratio = float(request["downsample_ratio"])
    crop = [int(v) for v in request["crop"]]
    segments = [{"start_seconds": float(s["start_seconds"]), "frames": int(s["frames"])}
                for s in request["segments"]]
    total_frames = sum(s["frames"] for s in segments)

    if not source.is_file():
        raise Failure("SOURCE_NOT_FOUND", f"исходник не найден: {source}")
    if not weights.is_file():
        raise Failure("WEIGHTS_NOT_FOUND", f"веса не найдены: {weights}")
    if not segments or any(s["frames"] <= 0 for s in segments):
        raise Failure("SEGMENTS_INVALID", "segments должны содержать frames > 0")
    if out_h <= 0 or out_w <= 0:
        raise Failure("OUT_SIZE_INVALID", "out_size должен быть положительным")
    for protected_root in request.get("protected_output_roots", []):
        root = Path(protected_root).resolve()
        try:
            out_dir.relative_to(root)
        except ValueError:
            continue
        raise Failure("OUT_PROTECTED_ROOT", "каталог результата попадает в защищённый корень исходных данных")
    if masks_dir != out_dir / "masks":
        raise Failure("OUT_LAYOUT", "masks_dir должен быть out_dir/masks")
    source_w = int(request.get("source_width") or 0)
    source_h = int(request.get("source_height") or 0)
    if source_w and source_h:
        x, y, w, h = crop
        if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > source_w or y + h > source_h:
            raise Failure("CROP_INVALID", f"crop {crop} вне исходника {source_w}x{source_h}")

    weights_sha = sha256_file(weights)
    expected_sha = request.get("weights_sha256")
    if expected_sha and weights_sha != expected_sha:
        raise Failure("WEIGHTS_SHA_MISMATCH",
                      f"SHA-256 весов не совпал: {weights_sha} != {expected_sha}",
                      {"expected": expected_sha, "actual": weights_sha})

    gpu_before = gpu_info()
    load_started = time.perf_counter()
    session, available, active = make_session(weights, "cuda")
    load_seconds = time.perf_counter() - load_started
    inputs = {i.name: i for i in session.get_inputs()}
    outputs = [o.name for o in session.get_outputs()]
    missing = [n for n in ("src", "r1i", "r2i", "r3i", "r4i", "downsample_ratio") if n not in inputs]
    if missing:
        raise Failure("MODEL_INPUTS", f"в модели нет входов: {missing}")
    io = session.io_binding()
    for name in outputs:
        io.bind_output(name, "cuda", 0)
    ratio_ort = ort.OrtValue.ortvalue_from_numpy(np.asarray([ratio], dtype=np.float32), "cuda", 0)
    zero = np.zeros((1, 1, 1, 1), dtype=np.float32)

    def fresh_rec():
        return [ort.OrtValue.ortvalue_from_numpy(zero.copy(), "cuda", 0) for _ in range(4)]

    sampler = VramSampler()
    sampler.start()
    baseline = gpu_before.get("memory_used_mib")

    masks_dir.mkdir(parents=True, exist_ok=True)
    result = {
        "schema": 1,
        "kind": "rvm-matte",
        "created": now_iso(),
        "python": sys.version.split()[0],
        "executable": sys.executable,
        "packages": packages(),
        "onnxruntime": ort.__version__,
        "provider": active[0],
        "session_providers": active,
        "available_providers": available,
        "gpu": gpu_before,
        "source": {
            "path": str(source),
            "sha256": request.get("source_sha256"),
            "bytes": request.get("source_bytes"),
            "probe": request.get("source_probe"),
        },
        "weights": {"path": str(weights), "sha256": weights_sha, "bytes": weights.stat().st_size},
        "params": {
            "crop720": request.get("crop720"),
            "crop_source": crop,
            "input_size": [out_w, out_h],
            "downsample_ratio": ratio,
            "segments": segments,
            "state_reset_frame_indices": [],
        },
        "load_seconds": round(load_seconds, 3),
        "frames": total_frames,
        "masks": 0,
    }

    # Warm up on the first frame of the first segment, then reset recurrent state.
    first_segment = segments[0]
    first_iter = frame_reader(source, first_segment["start_seconds"], first_segment["frames"], crop, out_w, out_h)
    try:
        warm_frame = next(first_iter)
    except StopIteration:
        raise Failure("SOURCE_FRAMES", "не удалось декодировать первый кадр для прогрева")
    rec = fresh_rec()
    warm_started = time.perf_counter()
    for _ in range(int(request.get("warmup", 5))):
        _, rec, _ = infer(session, io, outputs, warm_frame, out_w, out_h, rec, ratio_ort)
    warm_seconds = time.perf_counter() - warm_started
    del rec
    result["warmup_frames"] = int(request.get("warmup", 5))
    result["warmup_seconds"] = round(warm_seconds, 3)

    infer_s = 0.0
    write_s = 0.0
    decode_s = 0.0
    alpha_means = []
    alpha_mins = []
    alpha_maxes = []
    infer_ms = []
    hash_all = hashlib.sha256()
    reset_indices = []
    global_index = 0
    started = time.perf_counter()

    for segment_index, segment in enumerate(segments):
        if segment_index == 0:
            frames = chain((warm_frame,), first_iter)
        else:
            frames = frame_reader(source, segment["start_seconds"], segment["frames"], crop, out_w, out_h)
        rec = fresh_rec()
        reset_indices.append(global_index)
        for _ in range(segment["frames"]):
            tick = time.perf_counter()
            try:
                frame = next(frames)
            except StopIteration:
                raise Failure("SOURCE_FRAMES", f"сегмент {segment_index} закончился раньше")
            decode_s += time.perf_counter() - tick
            if _STOP:
                raise Failure("CANCELLED", "прогон отменён")
            alpha, rec, infer_time = infer(session, io, outputs, frame, out_w, out_h, rec, ratio_ort)
            infer_s += infer_time
            gray = np.rint(np.clip(alpha, 0.0, 1.0) * 255.0).astype(np.uint8)
            tick = time.perf_counter()
            ok = cv2.imwrite(str(masks_dir / f"{global_index:05d}.png"), gray,
                             [cv2.IMWRITE_PNG_COMPRESSION, 3])
            write_s += time.perf_counter() - tick
            if not ok:
                raise Failure("MASK_WRITE", f"не удалось записать маску {global_index}")
            hash_all.update(gray.tobytes())
            alpha_means.append(float(gray.mean()) / 255.0)
            alpha_mins.append(float(gray.min()) / 255.0)
            alpha_maxes.append(float(gray.max()) / 255.0)
            infer_ms.append(round(infer_time * 1000.0, 2))
            global_index += 1
            print(json.dumps({"event": "progress", "done": global_index, "total": total_frames,
                              "segment": segment_index, "reset": reset_indices[-1]}), flush=True)

    total_seconds = time.perf_counter() - started
    del rec
    vram_peak = sampler.stop()
    if global_index != total_frames:
        raise Failure("FRAME_COUNT", f"записано {global_index} масок вместо {total_frames}")

    result["params"]["state_reset_frame_indices"] = reset_indices
    result["masks"] = global_index
    result["masks_sha256_combined"] = hash_all.hexdigest()
    result["timing"] = {
        "decode_seconds": round(decode_s, 3),
        "inference_seconds": round(infer_s, 3),
        "mask_write_seconds": round(write_s, 3),
        "end_to_end_seconds": round(total_seconds, 3),
        "end_to_end_fps": round(global_index / total_seconds, 3) if total_seconds else None,
        "inference_fps": round(global_index / infer_s, 3) if infer_s else None,
    }
    result["per_frame_infer_ms"] = {
        "min": min(infer_ms), "median": sorted(infer_ms)[len(infer_ms) // 2], "max": max(infer_ms),
    }
    result["alpha"] = {
        "mean_of_frame_means": round(float(np.mean(alpha_means)), 5),
        "min_frame_mean": round(float(np.min(alpha_means)), 5),
        "max_frame_mean": round(float(np.max(alpha_means)), 5),
        "frames_empty": sum(1 for value in alpha_maxes if value < 0.01),
        "frames_full": sum(1 for value in alpha_mins if value > 0.99),
    }
    result["vram"] = {
        "baseline_mib": baseline,
        "peak_sampled_mib": vram_peak,
        "samples": len(sampler.samples),
    }
    result["gpu_after"] = gpu_info()

    provenance_path = out_dir / "provenance.json"
    tmp = out_dir / f".provenance.json.tmp-{os.getpid()}"
    tmp.write_text(json.dumps(result, ensure_ascii=False, indent=1) + "\n")
    os.replace(tmp, provenance_path)
    print(json.dumps({"event": "done", "frames": global_index, "masks": global_index,
                      "provenance": str(provenance_path)}, ensure_ascii=False), flush=True)
    return result


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    p_pre = sub.add_parser("preflight")
    p_pre.add_argument("--weights", required=True)
    p_run = sub.add_parser("run")
    p_run.add_argument("--request", required=True)
    args = parser.parse_args()
    try:
        if args.command == "preflight":
            print(json.dumps(preflight(args.weights), ensure_ascii=False), flush=True)
            return 0
        run(args.request)
        return 0
    except Failure as error:
        payload = {"ok": False, "code": error.code, "message": error.message, "details": error.details}
        stream = sys.stderr if args.command == "run" else sys.stdout
        print(json.dumps(payload, ensure_ascii=False), file=stream, flush=True)
        return 2
    except Exception as error:  # pragma: no cover - unexpected path
        payload = {"ok": False, "code": "INTERNAL", "message": str(error)}
        stream = sys.stderr if args.command == "run" else sys.stdout
        print(json.dumps(payload, ensure_ascii=False), file=stream, flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
