#!/usr/bin/env python3
"""
Headless OpenAI-compatible HTTP server for Boson AI Higgs Audio v3 (4B)
using the native C++/CUDA engine (`audiocpp_engine.dll`) from Higgs Audio v3 Studio.
"""

from __future__ import annotations

import ctypes
import hmac
import ipaddress
import json
import logging
import math
import os
import struct
import threading
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Optional

import uvicorn
from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

logger = logging.getLogger(__name__)

AUDIOCPP_BACKEND_CUDA = 2


class AudioResultRaw(ctypes.Structure):
    _fields_ = [
        ("sample_rate", ctypes.c_int32),
        ("channels", ctypes.c_int32),
        ("sample_count", ctypes.c_size_t),
        ("samples", ctypes.POINTER(ctypes.c_float)),
        ("error", ctypes.c_char_p),
    ]


class ModelInfoRaw(ctypes.Structure):
    _fields_ = [
        ("family", ctypes.c_char_p),
        ("display_name", ctypes.c_char_p),
        ("weight_type", ctypes.c_char_p),
        ("model_root", ctypes.c_char_p),
    ]


ProgressFn = ctypes.CFUNCTYPE(
    None, ctypes.c_int32, ctypes.c_int32, ctypes.c_char_p, ctypes.c_void_p
)


def encode_pcm16_wav(samples_ptr: ctypes.POINTER(ctypes.c_float), count: int, sample_rate: int, channels: int) -> bytes:
    sr = max(8000, int(sample_rate or 24000))
    ch = max(1, int(channels or 1))
    data_bytes = count * 2
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_bytes,
        b"WAVE",
        b"fmt ",
        16,
        1,
        ch,
        sr,
        sr * ch * 2,
        ch * 2,
        16,
        b"data",
        data_bytes,
    )
    buf = bytearray(header)
    for i in range(count):
        v = samples_ptr[i]
        if not math.isfinite(v):
            v = 0.0
        elif v > 1.0:
            v = 1.0
        elif v < -1.0:
            v = -1.0
        pcm = int(round(v * 32767.0))
        if pcm > 32767:
            pcm = 32767
        elif pcm < -32768:
            pcm = -32768
        buf.extend(struct.pack("<h", pcm))
    return bytes(buf)


class HiggsEngineRuntime:
    def __init__(self, engine_dir: Path, model_dir: Path, weight_type: str = "q8_0") -> None:
        self.engine_dir = engine_dir
        self.model_dir = model_dir
        self.weight_type = weight_type
        self.lock = threading.Lock()
        self.dll_handles: list[Any] = []
        self.lib: Optional[ctypes.CDLL] = None
        self.handle: Optional[ctypes.c_void_p] = None
        self.loaded = False
        self.model_display = ""
        self._no_progress = ProgressFn(lambda _c, _t, _p, _u: None)

    def _close_dll_handles(self) -> None:
        while self.dll_handles:
            dll_handle = self.dll_handles.pop()
            try:
                dll_handle.close()
            except Exception as exc:
                logger.warning("Failed to close DLL directory handle: %s", exc)

    def start(self) -> None:
        if not self.engine_dir.is_dir():
            raise RuntimeError(f"Engine directory not found: {self.engine_dir}")
        if not self.model_dir.is_dir():
            raise RuntimeError(f"Model directory not found: {self.model_dir}")

        dll_path = self.engine_dir / "audiocpp_engine.dll"
        if not dll_path.is_file():
            raise RuntimeError(f"audiocpp_engine.dll not found at {dll_path}")

        if hasattr(os, "add_dll_directory"):
            self.dll_handles.append(os.add_dll_directory(str(self.engine_dir)))
        os.environ["PATH"] = f"{self.engine_dir};{os.environ.get('PATH', '')}"

        model_loaded = False
        try:
            lib = ctypes.CDLL(str(dll_path))
            lib.audiocpp_create.restype = ctypes.c_void_p
            lib.audiocpp_destroy.argtypes = [ctypes.c_void_p]
            lib.audiocpp_load_model.argtypes = [
                ctypes.c_void_p,
                ctypes.c_char_p,
                ctypes.c_int32,
                ctypes.c_int32,
                ctypes.c_int32,
                ctypes.c_char_p,
                ctypes.c_char_p,
            ]
            lib.audiocpp_load_model.restype = ctypes.c_int32
            lib.audiocpp_unload_model.argtypes = [ctypes.c_void_p]
            lib.audiocpp_is_model_loaded.argtypes = [ctypes.c_void_p]
            lib.audiocpp_is_model_loaded.restype = ctypes.c_bool
            lib.audiocpp_generate_tts.argtypes = [
                ctypes.c_void_p,
                ctypes.c_char_p,
                ctypes.c_char_p,
                ProgressFn,
                ctypes.c_void_p,
                ctypes.POINTER(AudioResultRaw),
            ]
            lib.audiocpp_generate_tts.restype = ctypes.c_int32
            lib.audiocpp_generate_voice_clone.argtypes = [
                ctypes.c_void_p,
                ctypes.c_char_p,
                ctypes.c_char_p,
                ctypes.c_char_p,
                ctypes.c_char_p,
                ProgressFn,
                ctypes.c_void_p,
                ctypes.POINTER(AudioResultRaw),
            ]
            lib.audiocpp_generate_voice_clone.restype = ctypes.c_int32
            lib.audiocpp_free_result.argtypes = [ctypes.POINTER(AudioResultRaw)]
            lib.audiocpp_last_error.argtypes = [ctypes.c_void_p]
            lib.audiocpp_last_error.restype = ctypes.c_char_p
            lib.audiocpp_get_model_info.argtypes = [ctypes.c_void_p, ctypes.POINTER(ModelInfoRaw)]
            lib.audiocpp_get_model_info.restype = ctypes.c_int32

            handle = lib.audiocpp_create()
            if not handle:
                raise RuntimeError("audiocpp_create returned NULL")

            self.lib = lib
            self.handle = ctypes.c_void_p(handle)

            threads = max(2, min(8, os.cpu_count() or 4))
            status = lib.audiocpp_load_model(
                self.handle,
                str(self.model_dir).encode("utf-8"),
                AUDIOCPP_BACKEND_CUDA,
                0,
                threads,
                self.weight_type.encode("utf-8"),
                b"{}",
            )
            if status != 0:
                err = lib.audiocpp_last_error(self.handle)
                msg = err.decode("utf-8", errors="replace") if err else f"status={status}"
                raise RuntimeError(f"audiocpp_load_model failed ({status}): {msg}")
            model_loaded = True

            info = ModelInfoRaw()
            if lib.audiocpp_get_model_info(self.handle, ctypes.byref(info)) == 0:
                fam = info.family.decode("utf-8", errors="replace") if info.family else "higgs"
                disp = info.display_name.decode("utf-8", errors="replace") if info.display_name else ""
                wt = info.weight_type.decode("utf-8", errors="replace") if info.weight_type else self.weight_type
                self.model_display = f"{disp or fam} [{wt}]"
            else:
                self.model_display = f"{self.model_dir.name} [{self.weight_type}]"

            self.loaded = True
        except Exception:
            lib_to_clean = self.lib
            handle_to_clean = self.handle
            self.handle = None
            self.lib = None
            self.loaded = False
            if lib_to_clean and handle_to_clean:
                try:
                    if model_loaded:
                        lib_to_clean.audiocpp_unload_model(handle_to_clean)
                except Exception as exc:
                    logger.warning("audiocpp_unload_model failed during startup rollback: %s", exc)
                finally:
                    try:
                        lib_to_clean.audiocpp_destroy(handle_to_clean)
                    except Exception as exc:
                        logger.warning("audiocpp_destroy failed during startup rollback: %s", exc)
            self._close_dll_handles()
            raise

    def stop(self) -> None:
        with self.lock:
            lib = self.lib
            handle = self.handle
            self.handle = None
            self.lib = None
            self.loaded = False
            try:
                if lib and handle:
                    try:
                        lib.audiocpp_unload_model(handle)
                    except Exception as exc:
                        logger.warning("audiocpp_unload_model failed during stop: %s", exc)
                    finally:
                        try:
                            lib.audiocpp_destroy(handle)
                        except Exception as exc:
                            logger.warning("audiocpp_destroy failed during stop: %s", exc)
            finally:
                self._close_dll_handles()

    def synthesize(
        self,
        text: str,
        options: dict[str, Any],
        ref_audio_path: Optional[str] = None,
        ref_text: Optional[str] = None,
    ) -> bytes:
        opts_json = json.dumps(options, ensure_ascii=False, allow_nan=False).encode("utf-8")
        result = AudioResultRaw()
        with self.lock:
            if not self.lib or not self.handle or not self.loaded:
                raise RuntimeError("Higgs model is not loaded")
            if ref_audio_path:
                status = self.lib.audiocpp_generate_voice_clone(
                    self.handle,
                    text.encode("utf-8"),
                    ref_audio_path.encode("utf-8"),
                    (ref_text or "").encode("utf-8"),
                    opts_json,
                    self._no_progress,
                    None,
                    ctypes.byref(result),
                )
            else:
                status = self.lib.audiocpp_generate_tts(
                    self.handle,
                    text.encode("utf-8"),
                    opts_json,
                    self._no_progress,
                    None,
                    ctypes.byref(result),
                )

            try:
                if status != 0:
                    err_msg = (
                        result.error.decode("utf-8", errors="replace")
                        if result.error
                        else f"status={status}"
                    )
                    raise RuntimeError(f"Synthesis failed ({status}): {err_msg}")
                if not result.samples or result.sample_count <= 0:
                    raise RuntimeError("Engine returned empty audio buffer")
                return encode_pcm16_wav(
                    result.samples,
                    int(result.sample_count),
                    int(result.sample_rate),
                    int(result.channels),
                )
            finally:
                self.lib.audiocpp_free_result(ctypes.byref(result))


def resolve_default_studio_root() -> Path:
    env_root = os.environ.get("HIGGS_STUDIO_DIR", "").strip()
    if env_root:
        return Path(env_root)
    return Path(r"D:\HiggsAudioV3Studio\Higgs Audio v3 Studio 0.3.0 Portable")


STUDIO_ROOT = resolve_default_studio_root()
ENGINE_DIR = Path(os.environ.get("HIGGS_ENGINE_DIR", "").strip() or (STUDIO_ROOT / "resources" / "engine"))
MODEL_NAME = os.environ.get("HIGGS_MODEL_NAME", "higgs-q8_0").strip() or "higgs-q8_0"
MODEL_DIR = Path(os.environ.get("HIGGS_MODEL_DIR", "").strip() or (STUDIO_ROOT / "models" / MODEL_NAME))
WEIGHT_TYPE = os.environ.get("HIGGS_WEIGHT_TYPE", "").strip() or MODEL_NAME.replace("higgs-", "")
REQUIRED_API_KEY = os.environ.get("HIGGS_API_KEY", "").strip()

RUNTIME = HiggsEngineRuntime(ENGINE_DIR, MODEL_DIR, WEIGHT_TYPE)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        RUNTIME.start()
        yield
    finally:
        RUNTIME.stop()


app = FastAPI(title="Higgs Audio v3 Local CUDA Server", lifespan=lifespan)


def is_loopback_host(host: str) -> bool:
    raw = (host or "").strip()
    if not raw:
        return False
    if raw.startswith("[") and raw.endswith("]"):
        raw = raw[1:-1].strip()
    if raw.lower() in ("localhost", "localhost."):
        return True
    try:
        return ipaddress.ip_address(raw).is_loopback
    except ValueError:
        return False


def validate_bind_security(
    host: str,
    api_key: Optional[str] = None,
    allow_unauthenticated_network: Optional[bool] = None,
) -> None:
    if is_loopback_host(host):
        return
    effective_key = REQUIRED_API_KEY if api_key is None else api_key.strip()
    if effective_key:
        return
    if allow_unauthenticated_network is None:
        raw_opt_in = os.environ.get("HIGGS_ALLOW_UNAUTHENTICATED_NETWORK", "").strip().lower()
        allow_unauthenticated_network = raw_opt_in in ("1", "true", "yes", "on")
    if allow_unauthenticated_network:
        logger.warning(
            "Starting unauthenticated Higgs server on non-loopback host '%s' "
            "(HIGGS_ALLOW_UNAUTHENTICATED_NETWORK is enabled)",
            host,
        )
        return
    raise RuntimeError(
        f"Refusing to bind non-loopback host '{host}' without HIGGS_API_KEY. "
        "Set HIGGS_API_KEY for Bearer authentication, bind to 127.0.0.1/::1/localhost, "
        "or explicitly set HIGGS_ALLOW_UNAUTHENTICATED_NETWORK=1 to opt in."
    )


def verify_auth(authorization: Optional[str]) -> None:
    if not REQUIRED_API_KEY:
        return
    if not authorization or not isinstance(authorization, str):
        raise HTTPException(status_code=401, detail="Invalid or missing Bearer token")
    parts = authorization.strip().split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise HTTPException(status_code=401, detail="Invalid or missing Bearer token")
    provided_token = parts[1].strip()
    if not provided_token or not hmac.compare_digest(
        provided_token.encode("utf-8"),
        REQUIRED_API_KEY.encode("utf-8"),
    ):
        raise HTTPException(status_code=401, detail="Invalid or missing Bearer token")


def validate_response_format(response_format: str) -> str:
    fmt = (response_format or "").strip().lower()
    if fmt != "wav":
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported response_format '{response_format}'; only 'wav' is supported",
        )
    return fmt


class SpeechRequest(BaseModel):
    model: str = "current"
    input: str
    voice: str = "default"
    response_format: str = "wav"
    max_tokens: int = Field(default=1024, ge=1, le=8192)
    temperature: float = Field(default=0.85, ge=0.0, le=2.0, allow_inf_nan=False)
    top_p: float = Field(default=0.95, gt=0.0, le=1.0, allow_inf_nan=False)
    top_k: int = Field(default=50, ge=0, le=1000)
    seed: Optional[int] = Field(default=None, ge=-2147483648, le=4294967295)


class VoiceCloneRequest(BaseModel):
    input: str
    reference_audio_path: str
    reference_text: Optional[str] = None
    response_format: str = "wav"
    max_tokens: int = Field(default=1024, ge=1, le=8192)
    temperature: float = Field(default=0.85, ge=0.0, le=2.0, allow_inf_nan=False)
    top_p: float = Field(default=0.95, gt=0.0, le=1.0, allow_inf_nan=False)
    top_k: int = Field(default=50, ge=0, le=1000)
    seed: Optional[int] = Field(default=None, ge=-2147483648, le=4294967295)


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok" if RUNTIME.loaded else "loading",
        "loaded": RUNTIME.loaded,
        "model": RUNTIME.model_display or MODEL_NAME,
        "model_dir": str(MODEL_DIR),
        "engine_dir": str(ENGINE_DIR),
        "backend": "cuda",
    }


@app.get("/v1/models")
def list_models(authorization: Optional[str] = Header(default=None)) -> dict[str, Any]:
    verify_auth(authorization)
    models_root = MODEL_DIR.parent
    items = []
    if models_root.is_dir():
        for d in sorted(models_root.iterdir()):
            if d.is_dir():
                items.append({"id": d.name, "object": "model", "path": str(d)})
    return {"object": "list", "data": items}


@app.post("/v1/audio/speech")
def audio_speech(req: SpeechRequest, authorization: Optional[str] = Header(default=None)) -> Response:
    verify_auth(authorization)
    validate_response_format(req.response_format)
    text = req.input.strip()
    if not text:
        raise HTTPException(status_code=400, detail="input must not be empty")
    opts: dict[str, Any] = {
        "max_tokens": req.max_tokens,
        "temperature": req.temperature,
        "top_p": req.top_p,
        "top_k": req.top_k,
    }
    if req.seed is not None:
        opts["seed"] = req.seed
    try:
        wav_bytes = RUNTIME.synthesize(text=text, options=opts)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return Response(content=wav_bytes, media_type="audio/wav")


@app.post("/v1/higgs/voice-clone")
def voice_clone(req: VoiceCloneRequest, authorization: Optional[str] = Header(default=None)) -> Response:
    verify_auth(authorization)
    validate_response_format(req.response_format)
    text = req.input.strip()
    ref_path = req.reference_audio_path.strip()
    if not text or not ref_path:
        raise HTTPException(status_code=400, detail="input and reference_audio_path are required")
    if not Path(ref_path).is_file():
        raise HTTPException(status_code=400, detail=f"Reference audio file not found: {ref_path}")
    opts: dict[str, Any] = {
        "max_tokens": req.max_tokens,
        "temperature": req.temperature,
        "top_p": req.top_p,
        "top_k": req.top_k,
    }
    if req.seed is not None:
        opts["seed"] = req.seed
    try:
        wav_bytes = RUNTIME.synthesize(
            text=text,
            options=opts,
            ref_audio_path=ref_path,
            ref_text=(req.reference_text or "").strip() or None,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return Response(content=wav_bytes, media_type="audio/wav")


if __name__ == "__main__":
    host = os.environ.get("HIGGS_HOST", "127.0.0.1")
    port = int(os.environ.get("HIGGS_PORT", "7077"))
    validate_bind_security(host, REQUIRED_API_KEY)
    uvicorn.run(app, host=host, port=port, log_level="info")
