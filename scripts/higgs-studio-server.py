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
import re
import stat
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
REF_AUDIO_DIR = os.environ.get("HIGGS_REF_AUDIO_DIR", "").strip()
BIND_HOST = os.environ.get("HIGGS_HOST", "127.0.0.1").strip() or "127.0.0.1"

ALLOWED_REF_AUDIO_EXTENSIONS = frozenset({".wav", ".mp3", ".flac", ".ogg", ".m4a"})
_WINDOWS_RESERVED_DEVICE_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)
_FILE_ATTRIBUTE_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x0400)
_IO_REPARSE_TAG_SYMLINK = getattr(stat, "IO_REPARSE_TAG_SYMLINK", 0xA000000C)
_IO_REPARSE_TAG_MOUNT_POINT = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)
_IO_REPARSE_TAG_NAME_SURROGATE_MASK = 0x20000000
_IO_REPARSE_TAG_REMOTE_BLOCKLIST = frozenset(
    {
        0x8000000A,  # IO_REPARSE_TAG_DFS
        0x80000012,  # IO_REPARSE_TAG_DFSR
        0x80000014,  # IO_REPARSE_TAG_NFS
    }
)
_EXTENDED_LOCAL_DRIVE_RE = re.compile(r"^(?:\\\\\?\\|\\\?\?\\)([A-Za-z]:(?:[\\/].*)?)$")
_NT_OBJECT_PREFIX_RE = re.compile(
    r"^(?:[\\/]\?\?[\\/]|[\\/]device[\\/]|[\\/]global\?\?[\\/])",
    re.IGNORECASE,
)
_MAX_SYMLINK_HOPS = 32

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


def _reject_ref_path(detail: str = "Invalid or inaccessible reference_audio_path") -> None:
    raise HTTPException(status_code=400, detail=detail)


def _validate_raw_path_syntax(raw_path: str) -> str:
    if not isinstance(raw_path, str):
        _reject_ref_path()
    if "\x00" in raw_path or any(ord(ch) < 32 for ch in raw_path):
        _reject_ref_path()
    cleaned = raw_path.strip()
    if not cleaned:
        _reject_ref_path()
    # Reject UNC (\\, //, \/, /\) and Windows device/extended prefixes (\\.\, \\?\)
    if len(cleaned) >= 2 and cleaned[0] in ("\\", "/") and cleaned[1] in ("\\", "/"):
        _reject_ref_path()
    # Reject NT object namespace prefixes (\??\, \Device\, \Global??\)
    if _NT_OBJECT_PREFIX_RE.match(cleaned):
        _reject_ref_path()
    # Allow ':' only as a Windows drive specifier at index 1 followed by a slash
    if ":" in cleaned:
        is_drive_abs = (
            len(cleaned) >= 3
            and cleaned[0].isalpha()
            and cleaned[1] == ":"
            and cleaned[2] in ("\\", "/")
            and ":" not in cleaned[3:]
        )
        if not is_drive_abs:
            _reject_ref_path()

    segments = re.split(r"[\\/]+", cleaned)
    start_idx = 1 if (segments and len(segments[0]) == 2 and segments[0][0].isalpha() and segments[0][1] == ":") else 0
    for seg in segments[start_idx:]:
        if not seg or seg in (".", ".."):
            continue
        if seg.endswith(".") or seg.endswith(" "):
            _reject_ref_path()
        stem = seg.split(".", 1)[0].rstrip(" ").upper()
        if stem in _WINDOWS_RESERVED_DEVICE_NAMES:
            _reject_ref_path()
    return cleaned


def _normalize_link_target(target: str) -> str:
    if not isinstance(target, str) or not target.strip():
        _reject_ref_path()
    if "\x00" in target or any(ord(ch) < 32 for ch in target):
        _reject_ref_path()
    # os.readlink() on Windows NTFS junctions returns \\?\C:\... (or \??\C:\...).
    # Unwrap ONLY explicit local drive prefixes; UNC (\\?\UNC\...) and Volume GUIDs remain rejected.
    m = _EXTENDED_LOCAL_DRIVE_RE.match(target)
    if m:
        unwrapped = m.group(1)
        if len(unwrapped) == 2:
            unwrapped = unwrapped + "\\"
        return _validate_raw_path_syntax(unwrapped)
    return _validate_raw_path_syntax(target)


def _inspect_lstat_reparse(path: Path, st: os.stat_result) -> str:
    if stat.S_ISLNK(st.st_mode):
        return "link"
    reparse_tag = getattr(st, "st_reparse_tag", 0) or 0
    file_attrs = getattr(st, "st_file_attributes", 0) or 0
    is_reparse = bool(file_attrs & _FILE_ATTRIBUTE_REPARSE_POINT)

    if reparse_tag in (_IO_REPARSE_TAG_SYMLINK, _IO_REPARSE_TAG_MOUNT_POINT):
        return "link"
    if reparse_tag in _IO_REPARSE_TAG_REMOTE_BLOCKLIST:
        return "forbidden"
    if reparse_tag & _IO_REPARSE_TAG_NAME_SURROGATE_MASK:
        return "link"

    isjunction_fn = getattr(os.path, "isjunction", None)
    if callable(isjunction_fn):
        try:
            if isjunction_fn(path):
                return "link"
        except OSError:
            return "forbidden"

    if is_reparse and reparse_tag == 0:
        return "link"
    return "none"


def _split_path_for_walk(cleaned_path: str, base_dir: Path) -> tuple[Path, list[str]]:
    if os.name == "nt":
        if len(cleaned_path) >= 3 and cleaned_path[0].isalpha() and cleaned_path[1] == ":" and cleaned_path[2] in ("\\", "/"):
            anchor = Path(cleaned_path[:2].upper() + "\\")
            parts = [seg for seg in re.split(r"[\\/]+", cleaned_path[3:]) if seg]
            return anchor, parts
        base_str = _validate_raw_path_syntax(str(base_dir))
        if not (len(base_str) >= 3 and base_str[0].isalpha() and base_str[1] == ":" and base_str[2] in ("\\", "/")):
            _reject_ref_path()
        base_anchor = Path(base_str[:2].upper() + "\\")
        if cleaned_path.startswith("\\") or cleaned_path.startswith("/"):
            parts = [seg for seg in re.split(r"[\\/]+", cleaned_path[1:]) if seg]
            return base_anchor, parts
        base_parts = [seg for seg in re.split(r"[\\/]+", base_str[3:]) if seg]
        rel_parts = [seg for seg in re.split(r"[\\/]+", cleaned_path) if seg]
        return base_anchor, base_parts + rel_parts

    if cleaned_path.startswith("/"):
        return Path("/"), [seg for seg in cleaned_path.split("/") if seg]
    base_str = _validate_raw_path_syntax(str(base_dir))
    base_parts = [seg for seg in base_str.split("/") if seg]
    rel_parts = [seg for seg in cleaned_path.split("/") if seg]
    return Path("/"), base_parts + rel_parts


def _safe_resolve_local_path(
    raw_path: str,
    base_dir: Optional[Path] = None,
    expect_dir: bool = False,
) -> Path:
    cleaned = _validate_raw_path_syntax(raw_path)
    effective_base = base_dir if base_dir is not None else Path(os.getcwd())
    resolved, remaining = _split_path_for_walk(cleaned, effective_base)

    hops = 0
    last_st: Optional[os.stat_result] = None
    # Walk top-down so parent symlinks/junctions are inspected before descending into children,
    # preventing Windows from traversing a UNC junction and triggering outbound SMB.
    while remaining:
        part = remaining.pop(0)
        if part in ("", "."):
            continue
        if part == "..":
            resolved = resolved.parent
            last_st = None
            continue

        next_path = resolved / part
        try:
            st = os.lstat(next_path)
        except OSError:
            _reject_ref_path()

        kind = _inspect_lstat_reparse(next_path, st)
        if kind == "forbidden":
            _reject_ref_path()
        if kind == "link":
            hops += 1
            if hops > _MAX_SYMLINK_HOPS:
                _reject_ref_path()
            try:
                raw_target = os.readlink(next_path)
            except (OSError, ValueError):
                _reject_ref_path()
            norm_target = _normalize_link_target(raw_target)
            if os.name == "nt":
                if len(norm_target) >= 3 and norm_target[0].isalpha() and norm_target[1] == ":" and norm_target[2] in ("\\", "/"):
                    resolved = Path(norm_target[:2].upper() + "\\")
                    target_parts = [seg for seg in re.split(r"[\\/]+", norm_target[3:]) if seg]
                elif norm_target.startswith("\\") or norm_target.startswith("/"):
                    drive = resolved.drive
                    if not drive:
                        _reject_ref_path()
                    resolved = Path(drive.upper() + "\\")
                    target_parts = [seg for seg in re.split(r"[\\/]+", norm_target[1:]) if seg]
                else:
                    target_parts = [seg for seg in re.split(r"[\\/]+", norm_target) if seg]
            else:
                if norm_target.startswith("/"):
                    resolved = Path("/")
                    target_parts = [seg for seg in norm_target.split("/") if seg]
                else:
                    target_parts = [seg for seg in norm_target.split("/") if seg]
            remaining = target_parts + remaining
            last_st = None
            continue

        resolved = next_path
        last_st = st

    if last_st is None:
        try:
            last_st = os.lstat(resolved)
        except OSError:
            _reject_ref_path()
        if _inspect_lstat_reparse(resolved, last_st) != "none":
            _reject_ref_path()

    if expect_dir:
        if not stat.S_ISDIR(last_st.st_mode):
            _reject_ref_path()
    else:
        if not stat.S_ISREG(last_st.st_mode):
            _reject_ref_path()

    try:
        canonical = resolved.resolve(strict=True)
    except OSError:
        _reject_ref_path()

    _validate_raw_path_syntax(str(canonical))
    return canonical


def _is_path_within_root(candidate: Path, root: Path) -> bool:
    cand_norm = os.path.normcase(os.path.normpath(str(candidate)))
    root_norm = os.path.normcase(os.path.normpath(str(root)))
    try:
        return os.path.commonpath([cand_norm, root_norm]) == root_norm
    except ValueError:
        return False


def validate_reference_audio_path(
    raw_path: str,
    allowed_root: Optional[str | Path] = None,
    bind_host: Optional[str] = None,
) -> Path:
    if bind_host is None:
        env_host = os.environ.get("HIGGS_HOST")
        effective_host = (env_host if env_host is not None else BIND_HOST).strip() or "127.0.0.1"
    else:
        effective_host = bind_host.strip() or "127.0.0.1"

    if allowed_root is None:
        env_root = os.environ.get("HIGGS_REF_AUDIO_DIR")
        effective_root_raw = (env_root if env_root is not None else REF_AUDIO_DIR).strip()
    else:
        effective_root_raw = str(allowed_root).strip()

    if not effective_root_raw and not is_loopback_host(effective_host):
        raise HTTPException(
            status_code=400,
            detail="HIGGS_REF_AUDIO_DIR must be configured for voice-clone on non-loopback hosts",
        )

    cleaned = _validate_raw_path_syntax(raw_path)
    if cleaned.endswith("\\") or cleaned.endswith("/"):
        _reject_ref_path()

    # Check extension before any filesystem access to prevent non-audio file-existence probing
    leaf = re.split(r"[\\/]+", cleaned)[-1]
    if not leaf or leaf in (".", "..") or Path(leaf).suffix.lower() not in ALLOWED_REF_AUDIO_EXTENSIONS:
        _reject_ref_path()

    if effective_root_raw:
        resolved_root = _safe_resolve_local_path(effective_root_raw, expect_dir=True)
        if (
            os.name == "nt"
            and resolved_root.drive
            and len(cleaned) >= 2
            and cleaned[0].isalpha()
            and cleaned[1] == ":"
            and cleaned[:2].upper() != resolved_root.drive.upper()
        ):
            _reject_ref_path()
        canonical = _safe_resolve_local_path(cleaned, base_dir=resolved_root, expect_dir=False)
        if not _is_path_within_root(canonical, resolved_root):
            _reject_ref_path()
    else:
        canonical = _safe_resolve_local_path(cleaned, expect_dir=False)

    if canonical.suffix.lower() not in ALLOWED_REF_AUDIO_EXTENSIONS:
        _reject_ref_path()
    return canonical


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
    ref_path = req.reference_audio_path
    if not text or not ref_path.strip():
        raise HTTPException(status_code=400, detail="input and reference_audio_path are required")
    resolved_ref = validate_reference_audio_path(ref_path)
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
            ref_audio_path=str(resolved_ref),
            ref_text=(req.reference_text or "").strip() or None,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return Response(content=wav_bytes, media_type="audio/wav")


if __name__ == "__main__":
    host = os.environ.get("HIGGS_HOST", "127.0.0.1").strip() or "127.0.0.1"
    BIND_HOST = host
    port = int(os.environ.get("HIGGS_PORT", "7077"))
    validate_bind_security(host, REQUIRED_API_KEY)
    uvicorn.run(app, host=host, port=port, log_level="info")
