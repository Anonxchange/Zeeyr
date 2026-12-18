"""
Industrial-Grade Real-Time Seed-VC WebSocket Inference + Speaker Verification Worker.

Upgrades over naive chunked Seed-VC:
1. Pre-computed target speaker conditioning cache (`prompt_condition`, `mel2`, `style2`, `ce_dit`)
   extracted ONCE on `config` instead of re-encoding the reference audio on every 200ms hop.
2. Zero-disk in-memory tensor inference (FP16/BF16 autocast + optional `torch.compile` + config warm-up)
   with automatic fallback to `SeedVCWrapper.convert_voice` if an upstream fork differs.
3. SOLA (Synchronized Overlap-Add) phase-aligned cross-correlation stitching + configurable right-context
   lookahead (`SEED_VC_EXTRA_RIGHT_SAMPLES`) to eliminate 200ms boundary clicks & metallic comb filtering.
4. Soft-flush vs hard-flush so short pauses preserve acoustic context and prosody.
5. Compact binary WebSocket output (`"SVC2" + float32 delay_ms + G.711 mu-law`) + queue backlog shedding
   + SSRF-hardened reference audio fetching + per-session pitch/F0/steps configuration.

LICENSE NOTICE:
Seed-VC (https://github.com/Plachtaa/seed-vc) is licensed under GNU GPL-3.0.
If you distribute or deploy modified versions of Seed-VC or coupled code importing it,
comply with the GPL-3.0 license terms (source availability & license notices).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import inspect
import io
import ipaddress
import json
import logging
import os
import socket
import struct
import subprocess
import sys
import tempfile
import time
import wave
from dataclasses import dataclass
from math import gcd
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urlparse

import httpx
import numpy as np
import torch
import uvicorn
from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel
from scipy.signal import resample_poly

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger("seed-vc-worker")

app = FastAPI(title="Kall Seed-VC Real-Time Worker (Industrial)")

SEED_VC_API_KEY = (os.getenv("SEED_VC_API_KEY") or os.getenv("RVC_API_KEY") or "").strip()
SEED_VC_REPO_DIR = Path(os.getenv("SEED_VC_REPO_DIR", "/workspace/seed-vc")).resolve()
SEED_VC_DEVICE = os.getenv("SEED_VC_DEVICE", "cuda:0" if torch.cuda.is_available() else "cpu")
SEED_VC_STEPS = int(os.getenv("SEED_VC_STEPS", "4"))
SEED_VC_REF_SECONDS = float(os.getenv("SEED_VC_REF_SECONDS", "10"))
SEED_VC_CFG_RATE = float(os.getenv("SEED_VC_CFG_RATE", "0.7"))
SEED_VC_PITCH_SHIFT = int(os.getenv("SEED_VC_PITCH_SHIFT", "0"))
SEED_VC_F0_CONDITION = os.getenv("SEED_VC_F0_CONDITION", "false").lower() in ("1", "true", "yes")
SEED_VC_COMPILE = os.getenv("SEED_VC_COMPILE", "false").lower() in ("1", "true", "yes")
SEED_VC_USE_FP16 = os.getenv("SEED_VC_FP16", "true").lower() in ("1", "true", "yes")
SEED_VC_ALLOW_PRIVATE_REF = os.getenv("SEED_VC_ALLOW_PRIVATE_REF", "false").lower() in ("1", "true", "yes")
SEED_VC_MAX_REF_BYTES = int(os.getenv("SEED_VC_MAX_REF_BYTES", str(25 * 1024 * 1024)))
SEED_VC_MAX_CONCURRENCY = max(1, int(os.getenv("SEED_VC_MAX_CONCURRENCY", "1")))
SEED_VC_MAX_PENDING_HOPS = max(1, int(os.getenv("SEED_VC_MAX_PENDING_HOPS", "2")))
SEED_VC_CACHE_DIR = Path(os.getenv("SEED_VC_CACHE_DIR", "/tmp/seedvc_ref_cache"))
SEED_VC_CACHE_DIR.mkdir(parents=True, exist_ok=True)

# Sliding window parameters @ 16kHz mono PCM16 input
INPUT_SR = 16000
BLOCK_SAMPLES = int(os.getenv("SEED_VC_BLOCK_SAMPLES", "3200"))          # 200ms new speech per hop
CONTEXT_SAMPLES = int(os.getenv("SEED_VC_CONTEXT_SAMPLES", "8000"))      # 500ms left context
EXTRA_RIGHT_SAMPLES = int(os.getenv("SEED_VC_EXTRA_RIGHT_SAMPLES", "640"))  # 40ms lookahead right context
SOLA_LEN_8K = int(os.getenv("SEED_VC_SOLA_LEN_8K", "120"))               # 15ms @ 8kHz overlap-add
SOLA_SEARCH_8K = int(os.getenv("SEED_VC_SOLA_SEARCH_8K", "96"))          # 12ms @ 8kHz phase search
SPEAKER_SIM_THRESHOLD = float(os.getenv("SPEAKER_SIM_THRESHOLD", "0.72"))

_model_lock = asyncio.Lock()
_infer_semaphore = asyncio.Semaphore(SEED_VC_MAX_CONCURRENCY)
_seedvc_wrapper: Optional[Any] = None
_seedvc_load_error: Optional[str] = None
_speaker_encoder: Optional[Any] = None
_fast_tensor_supported: Optional[bool] = None


@dataclass
class CachedReference:
    cache_key: str
    wav_path: Path
    float_16k: np.ndarray
    # Cached Seed-VC v1 tensors (populated when wrapper exposes internal modules)
    prompt_condition: Optional[torch.Tensor] = None
    mel2: Optional[torch.Tensor] = None
    style2: Optional[torch.Tensor] = None
    out_sr: int = 22050
    f0_condition: bool = False


_ref_wav_cache: dict[str, CachedReference] = {}


def verify_bearer_token(auth_header: Optional[str]) -> bool:
    if not SEED_VC_API_KEY:
        return False
    if not auth_header or not auth_header.startswith("Bearer "):
        return False
    provided = auth_header[7:].strip()
    return hmac.compare_digest(provided, SEED_VC_API_KEY)


def validate_reference_url(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme not in ("https", "http"):
        raise RuntimeError("referenceAudioUrl must use http:// or https://")
    host = (parsed.hostname or "").strip().lower()
    if not host:
        raise RuntimeError("referenceAudioUrl is missing a valid hostname")
    if SEED_VC_ALLOW_PRIVATE_REF:
        return
    if host in ("localhost", "127.0.0.1", "::1") or host.endswith(".local") or host.endswith(".internal"):
        raise RuntimeError("Private/loopback referenceAudioUrl hosts are blocked.")
    try:
        infos = socket.getaddrinfo(host, None)
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
                raise RuntimeError("referenceAudioUrl resolves to a non-public IP address.")
    except socket.gaierror as exc:
        raise RuntimeError(f"Could not resolve referenceAudioUrl host: {exc}") from exc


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


def resample_audio(samples: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or samples.size == 0:
        return samples.astype(np.float32)
    g = gcd(int(src_sr), int(dst_sr))
    return resample_poly(samples.astype(np.float32), int(dst_sr) // g, int(src_sr) // g).astype(np.float32)


def decode_audio_bytes_to_16k_mono(raw_bytes: bytes, mime_hint: str = "audio/wav") -> np.ndarray:
    """Decode WAV/WebM/MP3/OGG/M4A bytes to float32 [-1, 1] mono 16kHz numpy array."""
    try:
        import soundfile as sf  # type: ignore

        data, sr = sf.read(io.BytesIO(raw_bytes), dtype="float32", always_2d=True)
        mono = data.mean(axis=1)
        return resample_audio(mono, int(sr), INPUT_SR)
    except Exception:
        pass

    ext = "webm"
    clean_mime = mime_hint.split(";")[0].strip().lower()
    if "wav" in clean_mime:
        ext = "wav"
    elif "mp3" in clean_mime or "mpeg" in clean_mime:
        ext = "mp3"
    elif "ogg" in clean_mime:
        ext = "ogg"
    elif "mp4" in clean_mime or "m4a" in clean_mime or "aac" in clean_mime:
        ext = "m4a"

    with tempfile.NamedTemporaryFile(suffix=f".{ext}", delete=True) as src_tmp, tempfile.NamedTemporaryFile(
        suffix=".wav", delete=True
    ) as wav_tmp:
        src_tmp.write(raw_bytes)
        src_tmp.flush()
        proc = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-i",
                src_tmp.name,
                "-ac",
                "1",
                "-ar",
                str(INPUT_SR),
                "-f",
                "wav",
                wav_tmp.name,
            ],
            capture_output=True,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"ffmpeg decode failed: {proc.stderr.decode('utf-8', errors='ignore')[:300]}")
        with wave.open(wav_tmp.name, "rb") as wf:
            frames = wf.readframes(wf.getnframes())
        return np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0


def save_pcm16_wav(path: Path, float_mono: np.ndarray, sample_rate: int = INPUT_SR) -> None:
    int16 = np.clip(np.round(float_mono * 32767.0), -32768, 32767).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(int16.tobytes())


def get_seedvc_engine():
    """
    Load Seed-VC model from SEED_VC_REPO_DIR (Plachtaa/seed-vc).
    Optionally compiles CFM estimator with torch.compile when SEED_VC_COMPILE=true.
    """
    global _seedvc_wrapper, _seedvc_load_error, _fast_tensor_supported
    if _seedvc_wrapper is not None:
        return _seedvc_wrapper
    if _seedvc_load_error is not None:
        raise RuntimeError(_seedvc_load_error)

    if not SEED_VC_REPO_DIR.is_dir():
        _seedvc_load_error = (
            f"SEED_VC_REPO_DIR ({SEED_VC_REPO_DIR}) not found. Clone https://github.com/Plachtaa/seed-vc "
            "and set SEED_VC_REPO_DIR."
        )
        raise RuntimeError(_seedvc_load_error)

    if str(SEED_VC_REPO_DIR) not in sys.path:
        sys.path.insert(0, str(SEED_VC_REPO_DIR))

    try:
        from seed_vc_wrapper import SeedVCWrapper  # type: ignore

        wrapper = SeedVCWrapper(device=torch.device(SEED_VC_DEVICE))

        if SEED_VC_COMPILE and hasattr(torch, "compile") and "cuda" in str(SEED_VC_DEVICE):
            try:
                if hasattr(wrapper, "model") and hasattr(wrapper.model, "cfm"):
                    wrapper.model.cfm.estimator = torch.compile(
                        wrapper.model.cfm.estimator, mode="reduce-overhead"
                    )
                logger.info("Compiled Seed-VC CFM estimator with torch.compile")
            except Exception as compile_exc:
                logger.warning("torch.compile skipped: %s", compile_exc)

        _fast_tensor_supported = all(
            hasattr(wrapper, attr)
            for attr in ("model", "semantic_fn", "campplus_model", "to_mel", "sr")
        )
        _seedvc_wrapper = wrapper
        logger.info(
            "Loaded Seed-VC model device=%s steps=%d fastTensor=%s",
            SEED_VC_DEVICE,
            SEED_VC_STEPS,
            _fast_tensor_supported,
        )
        return _seedvc_wrapper
    except Exception as exc:
        _seedvc_load_error = f"Failed to initialize Seed-VC model: {exc}"
        raise RuntimeError(_seedvc_load_error) from exc


def get_speaker_encoder():
    global _speaker_encoder
    if _speaker_encoder is not None:
        return _speaker_encoder
    from resemblyzer import VoiceEncoder  # type: ignore

    _speaker_encoder = VoiceEncoder(device=SEED_VC_DEVICE if torch.cuda.is_available() else "cpu")
    logger.info("Loaded Resemblyzer speaker encoder for /verify-speaker")
    return _speaker_encoder


def _prepare_cached_ref_tensors_sync(wrapper: Any, ref: CachedReference, f0_condition: bool) -> CachedReference:
    """Extract and cache prompt_condition / mel2 / style2 once per reference voice."""
    if ref.prompt_condition is not None and ref.f0_condition == f0_condition:
        return ref
    if not _fast_tensor_supported:
        return ref

    try:
        device = torch.device(SEED_VC_DEVICE)
        model_sr = int(getattr(wrapper, "sr", 44100 if f0_condition else 22050))
        to_mel = getattr(wrapper, "to_mel_f0", None) if f0_condition else getattr(wrapper, "to_mel", None)
        if to_mel is None:
            to_mel = getattr(wrapper, "to_mel")
        model = getattr(wrapper, "model_f0", None) if f0_condition else getattr(wrapper, "model", None)
        if model is None:
            model = getattr(wrapper, "model")

        ref_model_sr = resample_audio(ref.float_16k, INPUT_SR, model_sr)
        max_len = model_sr * int(SEED_VC_REF_SECONDS)
        if ref_model_sr.size > max_len:
            ref_model_sr = ref_model_sr[:max_len]

        ref_16k = resample_audio(ref_model_sr, model_sr, INPUT_SR)
        ref_wave_tensor = torch.from_numpy(ref_model_sr).to(device).unsqueeze(0)
        ref_16k_tensor = torch.from_numpy(ref_16k).to(device).unsqueeze(0)

        with torch.inference_mode():
            mel2 = to_mel(ref_wave_tensor.float())
            target2_lengths = torch.LongTensor([mel2.size(2)]).to(device)
            S_ori = wrapper.semantic_fn(ref_16k_tensor)
            feat2 = torchaudio_fbank_kaldi(ref_16k_tensor, device)
            style2 = wrapper.campplus_model(feat2)

            if hasattr(model, "length_regulator"):
                cond_out = model.length_regulator(S_ori, ylens=target2_lengths, n_quantizers=3, f0=None)
                prompt_condition = cond_out[0] if isinstance(cond_out, tuple) else cond_out
            else:
                prompt_condition = None

        if prompt_condition is not None:
            ref.prompt_condition = prompt_condition.detach()
            ref.mel2 = mel2.detach()
            ref.style2 = style2.detach()
            ref.out_sr = model_sr
            ref.f0_condition = f0_condition
            logger.info("Cached Seed-VC prompt_condition tensors (%0.2fs @ %dHz)", ref_model_sr.size / model_sr, model_sr)
    except Exception as exc:
        logger.info("Fast tensor prompt cache unavailable, using wrapper.convert_voice fallback: %s", exc)
        ref.prompt_condition = None
    return ref


def torchaudio_fbank_kaldi(wave_16k_tensor: torch.Tensor, device: torch.device) -> torch.Tensor:
    import torchaudio  # type: ignore

    feat = torchaudio.compliance.kaldi.fbank(
        wave_16k_tensor, num_mel_bins=80, dither=0, sample_frequency=16000
    )
    feat = feat - feat.mean(dim=0, keepdim=True)
    return feat.unsqueeze(0).to(device)


async def fetch_reference_wav(voice_id: str, reference_audio_url: str, f0_condition: bool) -> CachedReference:
    if not reference_audio_url:
        raise RuntimeError("Missing referenceAudioUrl for Seed-VC zero-shot conversion.")
    validate_reference_url(reference_audio_url)
    cache_key = hashlib.sha256(
        f"{voice_id}|{reference_audio_url}|{SEED_VC_REF_SECONDS}".encode("utf-8")
    ).hexdigest()[:24]
    cached = _ref_wav_cache.get(cache_key)
    target_wav = SEED_VC_CACHE_DIR / f"{cache_key}.wav"

    if cached is not None and cached.wav_path.is_file():
        return cached

    if target_wav.is_file() and target_wav.stat().st_size > 1000:
        raw_bytes = target_wav.read_bytes()
        float_16k = await asyncio.to_thread(decode_audio_bytes_to_16k_mono, raw_bytes, "audio/wav")
    else:
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
            async with client.stream("GET", reference_audio_url) as resp:
                resp.raise_for_status()
                chunks: list[bytes] = []
                total = 0
                async for part in resp.aiter_bytes():
                    total += len(part)
                    if total > SEED_VC_MAX_REF_BYTES:
                        raise RuntimeError("Reference audio exceeds maximum allowed size.")
                    chunks.append(part)
                raw = b"".join(chunks)
                content_type = resp.headers.get("content-type", "audio/wav")

        float_16k = await asyncio.to_thread(decode_audio_bytes_to_16k_mono, raw, content_type)
        max_ref_samples = int(INPUT_SR * SEED_VC_REF_SECONDS)
        if float_16k.size > max_ref_samples:
            float_16k = float_16k[:max_ref_samples]
        if float_16k.size < INPUT_SR // 2:
            raise RuntimeError("Reference voice sample is too short after decoding.")
        await asyncio.to_thread(save_pcm16_wav, target_wav, float_16k, INPUT_SR)

    ref = CachedReference(cache_key=cache_key, wav_path=target_wav, float_16k=float_16k)
    _ref_wav_cache[cache_key] = ref
    logger.info("Cached Seed-VC reference WAV for voiceId=%s (%0.2fs)", voice_id, float_16k.size / INPUT_SR)
    return ref


def sola_stitch(
    segment: np.ndarray,
    sola_buf: Optional[np.ndarray],
    sola_len: int = SOLA_LEN_8K,
    search_len: int = SOLA_SEARCH_8K,
) -> tuple[np.ndarray, Optional[np.ndarray]]:
    """
    SOLA (Synchronized Overlap-Add) phase-aligned stitching:
    Finds the lag offset in [0, search_len] maximizing normalized cross-correlation
    between `sola_buf` and `segment`, then overlap-adds with raised-cosine Hann ramps.
    Eliminates 200ms phase cancellation and metallic comb-filtering artifacts.
    """
    seg = segment.astype(np.float32)
    if seg.size <= sola_len + 4:
        return seg, sola_buf

    if sola_buf is None or sola_buf.size != sola_len:
        # First chunk: no previous buffer, hold back last sola_len samples
        return seg[:-sola_len], seg[-sola_len:].copy()

    max_search = min(search_len, max(0, seg.size - sola_len - 1))
    best_offset = 0
    ref_rms = float(np.sqrt(np.mean(sola_buf * sola_buf)))
    if max_search > 0 and ref_rms > 5e-4:
        # Normalized cross-correlation across [0 .. max_search] on voiced/active frames only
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


def _run_fast_tensor_infer(
    wrapper: Any,
    window_pcm16: np.ndarray,
    ref: CachedReference,
    steps: int,
    cfg_rate: float,
    f0_condition: bool,
    pitch_shift: int,
) -> tuple[np.ndarray, int]:
    """Direct GPU tensor inference reusing cached prompt_condition / mel2 / style2 (zero disk I/O)."""
    device = torch.device(SEED_VC_DEVICE)
    model_sr = ref.out_sr
    model = getattr(wrapper, "model_f0", None) if f0_condition else getattr(wrapper, "model", None)
    if model is None:
        model = getattr(wrapper, "model")
    vocoder = getattr(wrapper, "vocoder_fn", None) or getattr(wrapper, "bigvgan_model", None) or getattr(wrapper, "vocoder", None)

    src_16k = window_pcm16.astype(np.float32) / 32768.0
    src_model_sr = resample_audio(src_16k, INPUT_SR, model_sr)
    src_16k_t = torch.from_numpy(src_16k).to(device).unsqueeze(0)

    use_amp = SEED_VC_USE_FP16 and "cuda" in str(device)
    amp_dtype = torch.bfloat16 if (use_amp and torch.cuda.is_bf16_supported()) else torch.float16

    with torch.inference_mode():
        with torch.amp.autocast("cuda", dtype=amp_dtype, enabled=use_amp):
            S_alt = wrapper.semantic_fn(src_16k_t)
            target_len = int(src_model_sr.size / getattr(wrapper, "hop_length", 256))
            target_lengths = torch.LongTensor([max(1, target_len)]).to(device)
            cond_out = model.length_regulator(S_alt, ylens=target_lengths, n_quantizers=3, f0=None)
            cond = cond_out[0] if isinstance(cond_out, tuple) else cond_out

            assert ref.prompt_condition is not None and ref.mel2 is not None and ref.style2 is not None
            cat_condition = torch.cat([ref.prompt_condition, cond], dim=1)
            vc_target = model.cfm.inference(
                cat_condition,
                torch.LongTensor([cat_condition.size(1)]).to(device),
                ref.mel2,
                ref.style2,
                None,
                steps,
                inference_cfg_rate=cfg_rate,
            )
            vc_target = vc_target[:, :, ref.mel2.size(-1) :]
            if callable(vocoder):
                wave_out = vocoder(vc_target.float())
            else:
                raise RuntimeError("Wrapper vocoder callable not found")
            out_np = wave_out.squeeze().detach().float().cpu().numpy()
            return out_np, model_sr


def run_seedvc_window_sync(
    wrapper: Any,
    window_pcm16: np.ndarray,
    ref: CachedReference,
    keep_tail_samples_16k: int,
    right_trim_samples_16k: int,
    sola_buf_8k: Optional[np.ndarray],
    steps: int,
    cfg_rate: float,
    f0_condition: bool,
    pitch_shift: int,
) -> tuple[bytes, Optional[np.ndarray], float]:
    """
    Run Seed-VC zero-shot conversion on [left_context + new_hop + right_lookahead],
    discard right lookahead edge, resample to 8kHz, apply SOLA stitching, and encode G.711 mu-law.
    """
    t0 = time.perf_counter()
    out_float: Optional[np.ndarray] = None
    out_sr = 44100 if f0_condition else 22050

    if ref.prompt_condition is not None and not f0_condition and pitch_shift == 0:
        try:
            out_float, out_sr = _run_fast_tensor_infer(
                wrapper, window_pcm16, ref, steps, cfg_rate, f0_condition, pitch_shift
            )
        except Exception as fast_exc:
            logger.debug("Fast tensor path fallback (%s)", fast_exc)
            out_float = None

    if out_float is None:
        shm_dir = "/dev/shm" if Path("/dev/shm").is_dir() else None
        with tempfile.NamedTemporaryFile(suffix=".wav", dir=shm_dir, delete=True) as src_wav:
            save_pcm16_wav(Path(src_wav.name), window_pcm16.astype(np.float32) / 32768.0, INPUT_SR)
            kwargs: dict[str, Any] = {
                "source": src_wav.name,
                "target": str(ref.wav_path),
                "diffusion_steps": steps,
                "length_adjust": 1.0,
                "inference_cfg_rate": cfg_rate,
                "f0_condition": f0_condition,
                "auto_f0_adjust": True,
                "pitch_shift": pitch_shift,
                "stream_output": False,
            }
            sig = inspect.signature(wrapper.convert_voice)
            filtered_kwargs = {k: v for k, v in kwargs.items() if k in sig.parameters}
            result = wrapper.convert_voice(**filtered_kwargs)
            try:
                while True:
                    next(result)
            except StopIteration as done:
                audio = done.value
            if audio is None:
                raise RuntimeError("Seed-VC returned no audio.")
            out_sr = 44100 if f0_condition else 22050
            out_float = np.asarray(audio, dtype=np.float32)

    if out_float.ndim > 1:
        out_float = out_float.mean(axis=-1)
    if out_float.dtype == np.int16 or np.max(np.abs(out_float)) > 2.0:
        out_float = out_float.astype(np.float32) / 32768.0

    out_8k = resample_audio(out_float, out_sr, 8000)
    right_trim_8k = right_trim_samples_16k // 2
    if right_trim_8k > 0 and out_8k.size > right_trim_8k + SOLA_LEN_8K:
        out_8k = out_8k[:-right_trim_8k]

    hop_8k = keep_tail_samples_16k // 2
    want = hop_8k + (SOLA_LEN_8K + SOLA_SEARCH_8K if sola_buf_8k is not None else SOLA_LEN_8K)
    slice_8k = out_8k[-want:] if out_8k.size >= want else out_8k
    emitted_8k, next_sola_8k = sola_stitch(slice_8k, sola_buf_8k, SOLA_LEN_8K, SOLA_SEARCH_8K)

    mulaw = float_to_mulaw(emitted_8k)
    delay_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    return mulaw, next_sola_8k, delay_ms


def float_to_mulaw(samples: np.ndarray) -> bytes:
    return pcm16_to_mulaw(np.clip(np.round(samples * 32767.0), -32768, 32767).astype(np.int16))


async def convert(*args: Any) -> tuple[bytes, Optional[np.ndarray], float]:
    async with _infer_semaphore:
        return await asyncio.to_thread(run_seedvc_window_sync, *args)


def encode_output_frame(mulaw: bytes, delay_ms: float, binary_mode: bool) -> tuple[bool, Any]:
    if binary_mode:
        # "SVC2" (4B) + float32 delay_ms (4B) + mulaw bytes
        return True, b"SVC2" + struct.pack("<f", float(delay_ms)) + mulaw
    return False, json.dumps(
        {"type": "audio_mulaw", "mulawBase64": base64.b64encode(mulaw).decode("ascii"), "delayMs": delay_ms}
    )


class VerifySpeakerRequest(BaseModel):
    sampleBase64: str
    sampleMime: str = "audio/wav"
    liveBase64: str
    liveMime: str = "audio/webm"


def _trim_active_speech_16k(wav: np.ndarray, frame_len: int = 480) -> np.ndarray:
    """Keep active speech frames above adaptive floor so silence/pauses don't dilute embeddings."""
    if wav.size < frame_len * 2:
        return wav
    num_frames = wav.size // frame_len
    trimmed = wav[: num_frames * frame_len].reshape(num_frames, frame_len)
    rms = np.sqrt(np.mean(trimmed * trimmed, axis=1) + 1e-12)
    peak = float(np.percentile(rms, 90))
    thresh = max(0.008, peak * 0.14)
    active = trimmed[rms >= thresh]
    if active.size < INPUT_SR // 3:
        return wav
    return active.reshape(-1).astype(np.float32)


@app.get("/health")
async def health():
    repo_exists = SEED_VC_REPO_DIR.is_dir()
    campplus_ok = bool(_seedvc_wrapper is not None and hasattr(_seedvc_wrapper, "campplus_model"))
    encoder_ok = campplus_ok
    if not encoder_ok:
        try:
            import resemblyzer  # noqa: F401
            encoder_ok = True
        except Exception:
            encoder_ok = False

    return {
        "ok": _seedvc_wrapper is not None,
        "modelReady": _seedvc_wrapper is not None,
        "fastTensorSupported": bool(_fast_tensor_supported),
        "loadError": _seedvc_load_error,
        "engine": "seed-vc",
        "cuda": torch.cuda.is_available(),
        "device": SEED_VC_DEVICE,
        "seedVcRepoFound": repo_exists,
        "speakerVerifyReady": encoder_ok,
        "speakerVerifyBackend": "campplus" if campplus_ok else ("resemblyzer" if encoder_ok else "none"),
        "authRequired": bool(SEED_VC_API_KEY),
        "steps": SEED_VC_STEPS,
        "blockMs": int(BLOCK_SAMPLES * 1000 / INPUT_SR),
        "contextMs": int(CONTEXT_SAMPLES * 1000 / INPUT_SR),
        "rightLookaheadMs": int(EXTRA_RIGHT_SAMPLES * 1000 / INPUT_SR),
        "solaLen8k": SOLA_LEN_8K,
        "maxConcurrency": SEED_VC_MAX_CONCURRENCY,
    }


@app.post("/verify-speaker")
async def verify_speaker(req: VerifySpeakerRequest, authorization: Optional[str] = Header(default=None)):
    if not verify_bearer_token(authorization):
        raise HTTPException(status_code=401, detail="Unauthorized")
    try:
        sample_bytes = base64.b64decode(req.sampleBase64)
        live_bytes = base64.b64decode(req.liveBase64)
        sample_wav = await asyncio.to_thread(decode_audio_bytes_to_16k_mono, sample_bytes, req.sampleMime)
        live_wav = await asyncio.to_thread(decode_audio_bytes_to_16k_mono, live_bytes, req.liveMime)

        sample_active = _trim_active_speech_16k(sample_wav)
        live_active = _trim_active_speech_16k(live_wav)
        if sample_active.size < INPUT_SR // 2 or live_active.size < INPUT_SR // 2:
            return {
                "matched": False,
                "score": 0.0,
                "reason": "Audio sample has too little clear speech to verify speaker identity.",
            }

        def _compute_sim() -> tuple[float, str, float]:
            wrapper = _seedvc_wrapper
            if wrapper is None:
                try:
                    wrapper = get_seedvc_engine()
                except Exception:
                    wrapper = None

            if wrapper is not None and hasattr(wrapper, "campplus_model"):
                device = torch.device(SEED_VC_DEVICE)
                with torch.inference_mode():
                    t_a = torch.from_numpy(sample_active).to(device).unsqueeze(0)
                    t_b = torch.from_numpy(live_active).to(device).unsqueeze(0)
                    emb_a = wrapper.campplus_model(torchaudio_fbank_kaldi(t_a, device)).squeeze().float().cpu().numpy()
                    emb_b = wrapper.campplus_model(torchaudio_fbank_kaldi(t_b, device)).squeeze().float().cpu().numpy()
                denom = float(np.linalg.norm(emb_a) * np.linalg.norm(emb_b))
                sim_val = float(np.dot(emb_a, emb_b) / denom) if denom > 0 else 0.0
                threshold = float(os.getenv("CAMPPLUS_SIM_THRESHOLD", str(max(0.66, SPEAKER_SIM_THRESHOLD - 0.04))))
                return sim_val, "campplus", threshold

            from resemblyzer import preprocess_wav  # type: ignore

            enc = get_speaker_encoder()
            emb_a = enc.embed_utterance(preprocess_wav(sample_active, source_sr=INPUT_SR))
            emb_b = enc.embed_utterance(preprocess_wav(live_active, source_sr=INPUT_SR))
            denom = float(np.linalg.norm(emb_a) * np.linalg.norm(emb_b))
            sim_val = float(np.dot(emb_a, emb_b) / denom) if denom > 0 else 0.0
            return sim_val, "resemblyzer", SPEAKER_SIM_THRESHOLD

        async with _model_lock:
            sim, backend, used_threshold = await asyncio.to_thread(_compute_sim)

        matched = sim >= used_threshold
        return {
            "matched": matched,
            "score": round(sim, 3),
            "backend": backend,
            "reason": (
                f"Live verification speech matched your reference sample ({backend})."
                if matched
                else f"Speaker similarity ({sim:.2f}) was below required threshold ({used_threshold:.2f})."
            ),
        }
    except Exception as exc:
        logger.warning("verify-speaker error: %s", exc)
        raise HTTPException(status_code=500, detail=str(exc))


async def handle_seedvc_websocket(ws: WebSocket):
    auth = ws.headers.get("authorization", "")
    if not verify_bearer_token(auth):
        await ws.close(code=1008, reason="Unauthorized")
        return

    await ws.accept()
    voice_id = "default"
    cached_ref: Optional[CachedReference] = None
    wrapper: Optional[Any] = None
    binary_audio = False
    session_steps = SEED_VC_STEPS
    session_cfg = SEED_VC_CFG_RATE
    session_pitch = SEED_VC_PITCH_SHIFT
    session_f0 = SEED_VC_F0_CONDITION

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
                    await ws.send_text(json.dumps({"type": "pong", "model": "seed-vc"}))
                    continue

                if msg_type == "config":
                    voice_id = str(ctrl.get("voiceId") or "default")
                    ref_url = str(ctrl.get("referenceAudioUrl") or "").strip()
                    binary_audio = bool(ctrl.get("binaryAudio", False))
                    if isinstance(ctrl.get("diffusionSteps"), (int, float)):
                        session_steps = max(2, min(12, int(ctrl["diffusionSteps"])))
                    if isinstance(ctrl.get("cfgRate"), (int, float)):
                        session_cfg = max(0.0, min(1.0, float(ctrl["cfgRate"])))
                    if isinstance(ctrl.get("pitchShift"), (int, float)):
                        session_pitch = max(-12, min(12, int(ctrl["pitchShift"])))
                    if isinstance(ctrl.get("f0Condition"), bool):
                        session_f0 = ctrl["f0Condition"]

                    sola_buf_8k = None
                    cached_ref = None
                    try:
                        async with _model_lock:
                            wrapper = await asyncio.to_thread(get_seedvc_engine)
                        ref = await fetch_reference_wav(voice_id, ref_url, session_f0)
                        async with _infer_semaphore:
                            ref = await asyncio.to_thread(
                                _prepare_cached_ref_tensors_sync, wrapper, ref, session_f0
                            )
                            # Silent warm-up pass so CUDA kernels compile BEFORE live speech
                            warm_win = np.zeros(CONTEXT_SAMPLES + BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES, dtype=np.int16)
                            await asyncio.to_thread(
                                run_seedvc_window_sync,
                                wrapper,
                                warm_win,
                                ref,
                                BLOCK_SAMPLES,
                                EXTRA_RIGHT_SAMPLES,
                                None,
                                session_steps,
                                session_cfg,
                                session_f0,
                                session_pitch,
                            )
                        cached_ref = ref
                        await ws.send_text(
                            json.dumps(
                                {
                                    "type": "ready",
                                    "model": "seed-vc",
                                    "voiceId": voice_id,
                                    "sampleRate": 8000,
                                    "format": "mulaw_8000",
                                    "binaryAudio": binary_audio,
                                    "fastTensor": bool(cached_ref.prompt_condition is not None),
                                }
                            )
                        )
                    except Exception as exc:
                        logger.error("Seed-VC config failed for voiceId=%s: %s", voice_id, exc)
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
                        if pending_new.size >= 320 and wrapper is not None and cached_ref is not None:
                            window = np.concatenate([context_buf, pending_new])
                            mulaw, sola_buf_8k, delay_ms = await convert(
                                wrapper,
                                window,
                                cached_ref,
                                int(pending_new.size),
                                0,
                                sola_buf_8k,
                                session_steps,
                                session_cfg,
                                session_f0,
                                session_pitch,
                            )
                            await send_audio(mulaw, delay_ms)
                        if sola_buf_8k is not None:
                            await send_audio(float_to_mulaw(sola_buf_8k), 0.0)
                            sola_buf_8k = None
                    except Exception as exc:
                        logger.exception("[seed-vc] %s error", msg_type)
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
                if wrapper is None or cached_ref is None:
                    await ws.send_text(
                        json.dumps(
                            {
                                "type": "error",
                                "message": "Seed-VC session not configured with reference audio yet.",
                            }
                        )
                    )
                    continue

                raw_bytes = odd_byte + raw_bytes
                usable = len(raw_bytes) - len(raw_bytes) % 2
                odd_byte = raw_bytes[usable:]
                pending_new = np.concatenate([pending_new, np.frombuffer(raw_bytes[:usable], dtype=np.int16)])

                # Queue-depth backpressure: shed stale queued hops if falling > 400ms behind real time
                max_buffered = BLOCK_SAMPLES * SEED_VC_MAX_PENDING_HOPS + EXTRA_RIGHT_SAMPLES
                if pending_new.size > max_buffered:
                    shed = pending_new.size - (BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES)
                    if shed > 0:
                        logger.warning("[seed-vc] Shedding %d stale samples to preserve real-time latency", shed)
                        context_buf = np.concatenate([context_buf, pending_new[:shed]])[-CONTEXT_SAMPLES:]
                        pending_new = pending_new[shed:]

                while pending_new.size >= BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES:
                    hop = pending_new[:BLOCK_SAMPLES]
                    lookahead = pending_new[BLOCK_SAMPLES : BLOCK_SAMPLES + EXTRA_RIGHT_SAMPLES]
                    pending_new = pending_new[BLOCK_SAMPLES:]
                    window = np.concatenate([context_buf, hop, lookahead])

                    try:
                        mulaw, sola_buf_8k, delay_ms = await convert(
                            wrapper,
                            window,
                            cached_ref,
                            BLOCK_SAMPLES,
                            EXTRA_RIGHT_SAMPLES,
                            sola_buf_8k,
                            session_steps,
                            session_cfg,
                            session_f0,
                            session_pitch,
                        )
                        hop_ms = BLOCK_SAMPLES * 1000 / INPUT_SR
                        log = logger.warning if delay_ms > hop_ms else logger.info
                        log("[seed-vc] voiceId=%s delayMs=%.1f budgetMs=%.0f", voice_id, delay_ms, hop_ms)
                        await send_audio(mulaw, delay_ms)
                    except WebSocketDisconnect:
                        raise
                    except Exception as exc:
                        logger.exception("[seed-vc] chunk error")
                        sola_buf_8k = None
                        await ws.send_text(json.dumps({"type": "error", "message": str(exc)}))

                    context_buf = np.concatenate([context_buf, hop])[-CONTEXT_SAMPLES:]

    except WebSocketDisconnect:
        pass


@app.websocket("/ws/seedvc")
async def seedvc_ws_route(ws: WebSocket):
    await handle_seedvc_websocket(ws)


@app.websocket("/ws/rvc")
async def rvc_alias_ws_route(ws: WebSocket):
    await handle_seedvc_websocket(ws)


if __name__ == "__main__":
    if not SEED_VC_API_KEY:
        sys.exit("Set SEED_VC_API_KEY before starting the worker.")
    try:
        get_seedvc_engine()
    except Exception:
        logger.exception("Seed-VC failed to load")
        sys.exit(1)
    port = int(os.getenv("PORT", "8010"))
    uvicorn.run(app, host="0.0.0.0", port=port, ws_ping_interval=15, ws_ping_timeout=15)
