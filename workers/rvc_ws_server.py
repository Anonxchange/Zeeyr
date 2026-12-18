"""
Industrial-Grade Real-Time RVC WebSocket Worker (FastAPI + PyTorch CUDA)
Streams 16kHz PCM16 mic chunks -> real-time RVC voice conversion -> 8kHz G.711 mu-law.

Upgrades over naive chunked RVC:
1. Direct in-memory `vc.pipeline` / `infer_array` inference path when supported by the installed
   `rvc-python` engine (zero disk WAV I/O), with fast `/dev/shm` or tempfile fallback.
2. SOLA (Synchronized Overlap-Add) phase-aligned cross-correlation stitching + configurable
   right-context lookahead (`RVC_EXTRA_RIGHT_SAMPLES`) to eliminate 100ms boundary clicks & metallic phase artifacts.
3. Silent CUDA/RMVPE warm-up pass on `config` before emitting `ready` so the first spoken word
   never triggers mid-call timeouts.
4. Soft-flush vs hard-flush so short pauses preserve left acoustic context and F0 continuity.
5. Compact `"SVC2"` binary WebSocket framing + queue-depth backlog shedding + per-session pitch/F0/indexRate params.
"""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging
import os
import re
import struct
import sys
import tempfile
import time
import wave
from math import gcd
from pathlib import Path
from typing import Any, Optional

import numpy as np
import torch
import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from scipy.signal import resample_poly

app = FastAPI(title="Kall Real-Time RVC Worker (Industrial)")
logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("rvc-worker")

RVC_MODELS_DIR = Path(os.getenv("RVC_MODELS_DIR", "./models"))
RVC_DEFAULT_MODEL = os.getenv("RVC_MODEL_PATH", "")
RVC_DEFAULT_INDEX = os.getenv("RVC_INDEX_PATH", "")
RVC_API_KEY = os.getenv("RVC_API_KEY", "").strip()
RVC_DEVICE = os.getenv("RVC_DEVICE", "cuda:0" if torch.cuda.is_available() else "cpu")
RVC_F0_METHOD = os.getenv("RVC_F0_METHOD", "rmvpe")
RVC_F0_UP_KEY = int(os.getenv("RVC_F0_UP_KEY", "0"))
RVC_INDEX_RATE = float(os.getenv("RVC_INDEX_RATE", "0.5"))
RVC_PROTECT = float(os.getenv("RVC_PROTECT", "0.33"))
RVC_MAX_CONCURRENCY = max(1, int(os.getenv("RVC_MAX_CONCURRENCY", "1")))
RVC_MAX_PENDING_HOPS = max(1, int(os.getenv("RVC_MAX_PENDING_HOPS", "3")))
RVC_LAZY_LOAD = os.getenv("RVC_LAZY_LOAD", "false").lower() in ("1", "true", "yes")

# Sliding window parameters @ 16kHz mono PCM16 input
INPUT_SR = 16000
BLOCK_SAMPLES = int(os.getenv("RVC_BLOCK_SAMPLES", "1600"))            # 100ms new audio per inference hop
CONTEXT_SAMPLES = int(os.getenv("RVC_CONTEXT_SAMPLES", "6400"))        # 400ms left context for smooth pitch/formants
EXTRA_RIGHT_SAMPLES = int(os.getenv("RVC_EXTRA_RIGHT_SAMPLES", "640")) # 40ms lookahead right context
SOLA_LEN_8K = int(os.getenv("RVC_SOLA_LEN_8K", "80"))                  # 10ms @ 8kHz overlap-add
SOLA_SEARCH_8K = int(os.getenv("RVC_SOLA_SEARCH_8K", "64"))            # 8ms @ 8kHz lag search

_rvc_engine: Optional[Any] = None
_loaded_model_key: Optional[str] = None
_model_lock = asyncio.Lock()
_infer_semaphore = asyncio.Semaphore(RVC_MAX_CONCURRENCY)


def verify_bearer_token(auth_header: Optional[str]) -> bool:
    if not RVC_API_KEY:
        return False
    if not auth_header or not auth_header.startswith("Bearer "):
        return False
    provided = auth_header[7:].strip()
    return hmac.compare_digest(provided, RVC_API_KEY)


def pcm16_to_mulaw(pcm: np.ndarray) -> bytes:
    """Pure-NumPy ITU-T G.711 mu-law encoder (Python 3.10+ compatible)."""
    if pcm.size == 0:
        return b""
    samples = pcm.astype(np.int32)
    sign = np.where(samples < 0, 0x80, 0)
    magnitude = np.clip(np.abs(samples), 0, 32767) + 0x84

    exponent = np.zeros_like(magnitude, dtype=np.int32)
    for exp in range(7, 0, -1):
        mask = (magnitude >= (1 << (exp + 7))) & (exponent == 0)
        exponent = np.where(mask, exp, exponent)

    mantissa = (magnitude >> (exponent + 3)) & 0x0F
    mulaw = (~(sign | (exponent << 4) | mantissa)) & 0xFF
    return mulaw.astype(np.uint8).tobytes()


def to_mulaw(samples: np.ndarray) -> bytes:
    return pcm16_to_mulaw(np.clip(np.round(samples), -32768, 32767).astype(np.int16))


def resample_audio(samples: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or samples.size == 0:
        return samples.astype(np.float32)
    g = gcd(int(src_sr), int(dst_sr))
    return resample_poly(samples.astype(np.float32), int(dst_sr) // g, int(src_sr) // g).astype(np.float32)


def sola_stitch(
    segment: np.ndarray,
    sola_buf: Optional[np.ndarray],
    sola_len: int = SOLA_LEN_8K,
    search_len: int = SOLA_SEARCH_8K,
) -> tuple[np.ndarray, Optional[np.ndarray]]:
    """
    SOLA (Synchronized Overlap-Add) phase-aligned stitching:
    Searches [0 .. search_len] for maximum normalized cross-correlation with `sola_buf`,
    eliminating periodic boundary clicks and phase-cancelled metallic artifacts.
    """
    seg = segment.astype(np.float32)
    if seg.size <= sola_len + 4:
        return seg, sola_buf

    if sola_buf is None or sola_buf.size != sola_len:
        return seg[:-sola_len], seg[-sola_len:].copy()

    max_search = min(search_len, max(0, seg.size - sola_len - 1))
    best_offset = 0
    ref_rms = float(np.sqrt(np.mean(sola_buf * sola_buf)))
    if max_search > 0 and ref_rms > 16.0:
        ref_energy = float(np.sqrt(np.sum(sola_buf * sola_buf)) + 1e-8)
        best_corr = -1e9
        for off in range(max_search + 1):
            cand = seg[off : off + sola_len]
            cand_energy = float(np.sqrt(np.sum(cand * cand)) + 1e-8)
            corr = float(np.dot(sola_buf, cand)) / (ref_energy * cand_energy)
            if corr > best_corr:
                best_corr = corr
                best_offset = off

    aligned = seg[best_offset:].copy()
    if aligned.size <= sola_len:
        return aligned, sola_buf

    ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, np.pi, sola_len, dtype=np.float32)))
    aligned[:sola_len] = sola_buf * (1.0 - ramp) + aligned[:sola_len] * ramp
    return aligned[:-sola_len], aligned[-sola_len:].copy()


def resolve_model_paths(voice_id: str) -> tuple[str, str]:
    if voice_id and voice_id != "default":
        if not re.fullmatch(r"[A-Za-z0-9_-]+", voice_id):
            return "", ""
        candidate_dir = RVC_MODELS_DIR / voice_id
        if candidate_dir.is_dir():
            pths = sorted(candidate_dir.glob("*.pth"))
            idxs = sorted(candidate_dir.glob("*.index"))
            if pths:
                return str(pths[0]), (str(idxs[0]) if idxs else "")
        direct_pth = RVC_MODELS_DIR / f"{voice_id}.pth"
        direct_idx = RVC_MODELS_DIR / f"{voice_id}.index"
        if direct_pth.is_file():
            return str(direct_pth), (str(direct_idx) if direct_idx.is_file() else "")
        return "", ""

    if RVC_DEFAULT_MODEL and Path(RVC_DEFAULT_MODEL).is_file():
        return RVC_DEFAULT_MODEL, RVC_DEFAULT_INDEX

    any_pths = sorted(RVC_MODELS_DIR.glob("*.pth")) if RVC_MODELS_DIR.is_dir() else []
    any_idxs = sorted(RVC_MODELS_DIR.glob("*.index")) if RVC_MODELS_DIR.is_dir() else []
    if any_pths:
        return str(any_pths[0]), (str(any_idxs[0]) if any_idxs else "")

    return "", ""


def get_or_load_rvc(
    voice_id: str,
    f0_method: str = RVC_F0_METHOD,
    f0_up_key: int = RVC_F0_UP_KEY,
    index_rate: float = RVC_INDEX_RATE,
    protect: float = RVC_PROTECT,
) -> tuple[Any, str]:
    global _rvc_engine, _loaded_model_key
    pth_path, idx_path = resolve_model_paths(voice_id)
    if not pth_path:
        raise RuntimeError(
            f"No RVC .pth model found for voiceId={voice_id!r} in {RVC_MODELS_DIR}"
        )

    model_key = f"{pth_path}|{idx_path}"
    if _rvc_engine is None or _loaded_model_key != model_key:
        from rvc_python.infer import RVCInference  # type: ignore

        engine = RVCInference(device=RVC_DEVICE)
        engine.load_model(
            pth_path,
            version="v2",
            index_path=idx_path if idx_path and Path(idx_path).is_file() else "",
        )
        _rvc_engine = engine
        _loaded_model_key = model_key

    _rvc_engine.set_params(
        f0method=f0_method,
        f0up_key=f0_up_key,
        index_rate=index_rate,
        filter_radius=3,
        resample_sr=0,
        rms_mix_rate=0.25,
        protect=protect,
    )
    return _rvc_engine, Path(pth_path).name


def _try_in_memory_infer(engine: Any, window_pcm16: np.ndarray, f0_up_key: int, f0_method: str, index_rate: float, protect: float) -> Optional[tuple[np.ndarray, int]]:
    """
    Bypass temp-file disk WAV creation when `rvc_python` exposes `infer_array` or `vc.pipeline`.
    Returns `(float32_audio, sample_rate)` or None to fall back to `infer_file`.
    """
    audio_f32 = window_pcm16.astype(np.float32) / 32768.0

    infer_array_fn = getattr(engine, "infer_array", None)
    if callable(infer_array_fn):
        res = infer_array_fn(audio_f32, INPUT_SR)
        if isinstance(res, tuple) and len(res) == 2:
            arr, sr = res
            return np.asarray(arr, dtype=np.float32), int(sr)

    vc = getattr(engine, "vc", None)
    pipeline = getattr(vc, "pipeline", None)
    net_g = getattr(vc, "net_g", None)
    hubert = getattr(vc, "hubert_model", None)
    cpt = getattr(vc, "cpt", None)
    tgt_sr = getattr(vc, "tgt_sr", None)
    if vc is not None and pipeline is not None and net_g is not None and hubert is not None and cpt is not None and tgt_sr:
        if_f0 = int(cpt.get("f0", 1)) if isinstance(cpt, dict) else 1
        version = getattr(vc, "version", "v2")
        file_index = getattr(engine, "index_path", "") or ""
        audio_opt = pipeline.pipeline(
            hubert,
            net_g,
            0,
            audio_f32,
            "",
            [0, 0, 0],
            f0_up_key,
            f0_method,
            file_index,
            index_rate,
            if_f0,
            3,
            int(tgt_sr),
            0,
            0.25,
            version,
            protect,
        )
        if audio_opt is not None:
            arr = np.asarray(audio_opt, dtype=np.float32)
            if np.max(np.abs(arr)) > 2.0:
                arr = arr / 32768.0
            return arr, int(tgt_sr)

    return None


def convert_window_sync(
    engine: Any,
    window_pcm16: np.ndarray,
    keep_tail_samples_16k: int,
    right_trim_samples_16k: int,
    sola_buf_8k: Optional[np.ndarray],
    f0_up_key: int,
    f0_method: str,
    index_rate: float,
    protect: float,
) -> tuple[bytes, Optional[np.ndarray], float]:
    """
    Run RVC conversion on [left_context + new_hop + right_lookahead],
    trim right lookahead edge, resample to 8kHz, SOLA-stitch, and encode G.711 mu-law.
    """
    t0 = time.perf_counter()
    in_mem = None
    try:
        in_mem = _try_in_memory_infer(engine, window_pcm16, f0_up_key, f0_method, index_rate, protect)
    except Exception as mem_exc:
        logger.debug("In-memory RVC path fallback: %s", mem_exc)
        in_mem = None

    if in_mem is not None:
        out_float, out_sr = in_mem
    else:
        shm_dir = "/dev/shm" if Path("/dev/shm").is_dir() else None
        with tempfile.NamedTemporaryFile(suffix=".wav", dir=shm_dir, delete=True) as tmp_in, tempfile.NamedTemporaryFile(
            suffix=".wav", dir=shm_dir, delete=True
        ) as tmp_out:
            with wave.open(tmp_in.name, "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(INPUT_SR)
                wf.writeframes(window_pcm16.tobytes())

            engine.infer_file(tmp_in.name, tmp_out.name)
            with wave.open(tmp_out.name, "rb") as wf_out:
                out_sr = wf_out.getframerate()
                out_frames = wf_out.readframes(wf_out.getnframes())

        out_pcm = np.frombuffer(out_frames, dtype=np.int16).astype(np.float32)
        if out_pcm.size == 0:
            raise RuntimeError("RVC returned no audio.")
        out_float = out_pcm / 32768.0

    if out_float.size == 0:
        raise RuntimeError("RVC returned empty audio.")

    out_8k = resample_audio(out_float, out_sr, 8000) * 32767.0
    right_trim_8k = right_trim_samples_16k // 2
    if right_trim_8k > 0 and out_8k.size > right_trim_8k + SOLA_LEN_8K:
        out_8k = out_8k[:-right_trim_8k]

    hop_8k = keep_tail_samples_16k // 2
    want = hop_8k + (SOLA_LEN_8K + SOLA_SEARCH_8K if sola_buf_8k is not None else SOLA_LEN_8K)
    segment = out_8k[-want:] if out_8k.size >= want else np.pad(out_8k, (want - out_8k.size, 0))
    emitted, next_sola = sola_stitch(segment, sola_buf_8k, SOLA_LEN_8K, SOLA_SEARCH_8K)

    mulaw = to_mulaw(emitted)
    delay_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    return mulaw, next_sola, delay_ms


async def convert(*args: Any) -> tuple[bytes, Optional[np.ndarray], float]:
    async with _infer_semaphore:
        return await asyncio.to_thread(convert_window_sync, *args)


def encode_output_frame(mulaw: bytes, delay_ms: float, binary_mode: bool) -> tuple[bool, Any]:
    if binary_mode:
        return True, b"SVC2" + struct.pack("<f", float(delay_ms)) + mulaw
    return False, json.dumps(
        {"type": "audio_mulaw", "mulawBase64": base64.b64encode(mulaw).decode("ascii"), "delayMs": delay_ms}
    )


@app.get("/health")
async def health():
    pth, _ = resolve_model_paths("default")
    return {
        "ok": _rvc_engine is not None,
        "cuda": torch.cuda.is_available(),
        "device": RVC_DEVICE,
        "engine": "rvc",
        "modelReady": bool(pth),
        "modelName": Path(pth).name if pth else None,
        "blockMs": int(BLOCK_SAMPLES * 1000 / INPUT_SR),
        "contextMs": int(CONTEXT_SAMPLES * 1000 / INPUT_SR),
        "rightLookaheadMs": int(EXTRA_RIGHT_SAMPLES * 1000 / INPUT_SR),
        "solaLen8k": SOLA_LEN_8K,
        "maxConcurrency": RVC_MAX_CONCURRENCY,
    }


@app.websocket("/ws/rvc")
async def rvc_websocket(ws: WebSocket):
    auth = ws.headers.get("authorization", "")
    if not verify_bearer_token(auth):
        await ws.close(code=1008, reason="Unauthorized")
        return

    await ws.accept()
    voice_id = "default"
    engine: Optional[Any] = None
    model_name = "unloaded"
    binary_audio = False
    session_pitch = RVC_F0_UP_KEY
    session_f0_method = RVC_F0_METHOD
    session_index_rate = RVC_INDEX_RATE
    session_protect = RVC_PROTECT

    context_buf = np.zeros(0, dtype=np.int16)
    pending_new = np.zeros(0, dtype=np.int16)
    sola_buf_8k: Optional[np.ndarray] = None
    odd_byte = b""

    async def send_audio(mulaw: bytes, delay_ms: float):
        if not mulaw:
            return
        is_bin, payload = encode_output_frame(mulaw, delay_ms, binary_audio)
        if is_bin:
            await ws.send_bytes(payload)
        else:
            await ws.send_text(payload)

    try:
        while True:
            message = await ws.receive()
            if message["type"] == "websocket.disconnect":
                break

            if message.get("text") is not None:
                try:
                    ctrl = json.loads(message["text"])
                except json.JSONDecodeError:
                    continue
                if not isinstance(ctrl, dict):
                    continue

                msg_type = ctrl.get("type")
                if msg_type == "ping":
                    await ws.send_text(json.dumps({"type": "pong", "model": model_name}))
                    continue

                if msg_type == "config":
                    voice_id = str(ctrl.get("voiceId") or "default")
                    binary_audio = bool(ctrl.get("binaryAudio", False))
                    if isinstance(ctrl.get("pitchShift"), (int, float)):
                        session_pitch = max(-12, min(12, int(ctrl["pitchShift"])))
                    if isinstance(ctrl.get("f0UpKey"), (int, float)):
                        session_pitch = max(-12, min(12, int(ctrl["f0UpKey"])))
                    if isinstance(ctrl.get("f0Method"), str) and ctrl["f0Method"] in ("rmvpe", "crepe", "pm", "harvest"):
                        session_f0_method = ctrl["f0Method"]
                    if isinstance(ctrl.get("indexRate"), (int, float)):
                        session_index_rate = max(0.0, min(1.0, float(ctrl["indexRate"])))
                    if isinstance(ctrl.get("protect"), (int, float)):
                        session_protect = max(0.0, min(0.5, float(ctrl["protect"])))

                    engine, sola_buf_8k = None, None
                    try:
                        async with _model_lock:
                            engine, model_name = await asyncio.to_thread(
                                get_or_load_rvc,
                                voice_id,
                                session_f0_method,
                                session_pitch,
                                session_index_rate,
                                session_protect,
                            )
                        async with _infer_semaphore:
                            warm_win = np.zeros(CONTEXT_SAMPLES + BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES, dtype=np.int16)
                            await asyncio.to_thread(
                                convert_window_sync,
                                engine,
                                warm_win,
                                BLOCK_SAMPLES,
                                EXTRA_RIGHT_SAMPLES,
                                None,
                                session_pitch,
                                session_f0_method,
                                session_index_rate,
                                session_protect,
                            )
                        await ws.send_text(
                            json.dumps(
                                {
                                    "type": "ready",
                                    "model": model_name,
                                    "voiceId": voice_id,
                                    "sampleRate": 8000,
                                    "format": "mulaw_8000",
                                    "binaryAudio": binary_audio,
                                }
                            )
                        )
                    except Exception as exc:
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))
                    continue

                if msg_type == "barge_in":
                    context_buf = np.zeros(0, dtype=np.int16)
                    pending_new = np.zeros(0, dtype=np.int16)
                    sola_buf_8k = None
                    continue

                if msg_type in ("flush", "soft_flush"):
                    is_hard_flush = msg_type == "flush"
                    try:
                        if pending_new.size >= 320 and engine is not None:
                            window = np.concatenate([context_buf, pending_new])
                            mulaw, sola_buf_8k, delay_ms = await convert(
                                engine,
                                window,
                                int(pending_new.size),
                                0,
                                sola_buf_8k,
                                session_pitch,
                                session_f0_method,
                                session_index_rate,
                                session_protect,
                            )
                            await send_audio(mulaw, delay_ms)
                        if sola_buf_8k is not None:
                            await send_audio(to_mulaw(sola_buf_8k), 0.0)
                            sola_buf_8k = None
                    except Exception as exc:
                        logger.exception("[rvc] %s error", msg_type)
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))
                    if is_hard_flush:
                        context_buf = np.zeros(0, dtype=np.int16)
                        pending_new = np.zeros(0, dtype=np.int16)
                    else:
                        if pending_new.size > 0:
                            context_buf = np.concatenate([context_buf, pending_new])[-CONTEXT_SAMPLES:]
                            pending_new = np.zeros(0, dtype=np.int16)
                    await ws.send_text(json.dumps({"type": "flushed" if is_hard_flush else "soft_flushed"}))
                    continue

            elif message.get("bytes") is not None:
                raw_bytes = message["bytes"]
                if not raw_bytes:
                    continue
                if engine is None:
                    try:
                        async with _model_lock:
                            engine, model_name = await asyncio.to_thread(
                                get_or_load_rvc,
                                voice_id,
                                session_f0_method,
                                session_pitch,
                                session_index_rate,
                                session_protect,
                            )
                    except Exception as exc:
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))
                        continue

                raw_bytes = odd_byte + raw_bytes
                usable = len(raw_bytes) - len(raw_bytes) % 2
                odd_byte = raw_bytes[usable:]
                pending_new = np.concatenate([pending_new, np.frombuffer(raw_bytes[:usable], dtype=np.int16)])

                # Queue-depth backpressure: shed stale audio if lagging > 300ms behind real time
                max_buffered = BLOCK_SAMPLES * RVC_MAX_PENDING_HOPS + EXTRA_RIGHT_SAMPLES
                if pending_new.size > max_buffered:
                    shed = pending_new.size - (BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES)
                    if shed > 0:
                        logger.warning("[rvc] Shedding %d stale samples to preserve real-time latency", shed)
                        context_buf = np.concatenate([context_buf, pending_new[:shed]])[-CONTEXT_SAMPLES:]
                        pending_new = pending_new[shed:]

                while pending_new.size >= BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES:
                    hop = pending_new[:BLOCK_SAMPLES]
                    lookahead = pending_new[BLOCK_SAMPLES : BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES]
                    pending_new = pending_new[BLOCK_SAMPLES:]
                    window = np.concatenate([context_buf, hop, lookahead])

                    try:
                        mulaw, sola_buf_8k, delay_ms = await convert(
                            engine,
                            window,
                            BLOCK_SAMPLES,
                            EXTRA_RIGHT_SAMPLES,
                            sola_buf_8k,
                            session_pitch,
                            session_f0_method,
                            session_index_rate,
                            session_protect,
                        )
                        hop_ms = BLOCK_SAMPLES * 1000 / INPUT_SR
                        log = logger.warning if delay_ms > hop_ms else logger.info
                        log("[rvc] voiceId=%s delayMs=%.1f budgetMs=%.0f", voice_id, delay_ms, hop_ms)
                        await send_audio(mulaw, delay_ms)
                    except WebSocketDisconnect:
                        raise
                    except Exception as exc:
                        logger.exception("[rvc] chunk error")
                        sola_buf_8k = None
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))

                    context_buf = np.concatenate([context_buf, hop])[-CONTEXT_SAMPLES:]

    except WebSocketDisconnect:
        pass


if __name__ == "__main__":
    if not RVC_API_KEY:
        sys.exit("Set RVC_API_KEY before starting the worker.")
    if not RVC_LAZY_LOAD:
        try:
            get_or_load_rvc("default")  # fail at startup, not on the first call
        except Exception:
            logger.exception("RVC failed to load")
            sys.exit(1)
    port = int(os.getenv("PORT", "8010"))
    uvicorn.run(app, host="0.0.0.0", port=port, ws_ping_interval=15, ws_ping_timeout=15)
