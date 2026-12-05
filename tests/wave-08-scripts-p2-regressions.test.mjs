/**
 * @file wave-08-scripts-p2-regressions.test.mjs
 * @description Focused regression tests for wave-08-scripts P2 findings:
 *   - AUD-965: encode_pcm16_wav guards non-finite (NaN/Inf) float samples instead of raising ValueError
 *   - AUD-966: HiggsEngineRuntime rolls back native handle + DLL directory handles on startup failure & isolates stop() cleanup
 *   - AUD-969: verify_auth uses constant-time hmac.compare_digest with case-insensitive Bearer parsing & non-loopback bind guard
 *   - AUD-967: SpeechRequest/VoiceCloneRequest enforce numeric Field bounds + allow_inf_nan=False, synthesize uses allow_nan=False
 *   - AUD-968: /v1/audio/speech and /v1/higgs/voice-clone reject unsupported response_format with HTTP 400
 *   - AUD-975: install-higgs-v3-studio.ps1 checks running server before uv and skips uv pip install when venv deps are ready
 *   - AUD-974: install-higgs-v3-studio.ps1 -StartServer -Launch launches GUI even when server is already running
 *   - AUD-979: killBrowserProc skips taskkill/kill when child process already exited (exitCode/signalCode)
 *   - AUD-978: runContour6LiveCdp closes knowledgeHub SQLite handle before removing tmpDir (no Windows EBUSY leak)
 *   - AUD-980: formatMegaDiagnosticSummary omits undefined metrics when Contour 5 fails early
 */

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { knowledgeHub } from '../core/sqlite-knowledge-hub.mjs';
import {
  formatMegaDiagnosticSummary,
  killBrowserProc,
  runContour5LiveGpu,
  runContour6LiveCdp,
} from '../scripts/run-mega-diagnostic.mjs';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HIGGS_SERVER_PY = path.join(REPO_ROOT, 'scripts', 'higgs-studio-server.py');
const HIGGS_INSTALL_PS1 = path.join(REPO_ROOT, 'scripts', 'install-higgs-v3-studio.ps1');

function mkTempDir(prefix) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return process.platform === 'win32' && typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(raw) : raw;
}

function rmTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  } catch {}
}

function findPythonExecutable() {
  for (const candidate of ['python', 'python3']) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
      return candidate;
    } catch {}
  }
  return '';
}

const PYTHON_EXE = findPythonExecutable();

/**
 * Runs a Python script that dynamically loads scripts/higgs-studio-server.py
 * with lightweight in-memory shims for fastapi/uvicorn/pydantic when not installed
 * in the system Python environment.
 */
function runHiggsPythonSnippet(snippet) {
  assert.ok(PYTHON_EXE, 'Python 3 executable must be available to run higgs-studio-server.py regression tests');
  const preamble = `
import asyncio, ctypes, hmac, importlib.util, io, json, logging, math, os, struct, sys, tempfile, types
from pathlib import Path

def install_stubs():
    if "uvicorn" not in sys.modules:
        uv_mod = types.ModuleType("uvicorn")
        uv_mod.run = lambda *a, **kw: None
        sys.modules["uvicorn"] = uv_mod

    if "fastapi" not in sys.modules:
        fa_mod = types.ModuleType("fastapi")
        class HTTPException(Exception):
            def __init__(self, status_code: int, detail: str = ""):
                super().__init__(detail)
                self.status_code = status_code
                self.detail = detail
        class FastAPI:
            def __init__(self, title="", lifespan=None):
                self.title = title
                self.lifespan = lifespan
                self.routes = {}
            def get(self, p):
                def dec(fn):
                    self.routes[("GET", p)] = fn
                    return fn
                return dec
            def post(self, p):
                def dec(fn):
                    self.routes[("POST", p)] = fn
                    return fn
                return dec
        def Header(default=None):
            return default
        fa_mod.FastAPI = FastAPI
        fa_mod.Header = Header
        fa_mod.HTTPException = HTTPException
        fa_mod.Request = object
        sys.modules["fastapi"] = fa_mod

        resp_mod = types.ModuleType("fastapi.responses")
        class Response:
            def __init__(self, content=b"", media_type="application/octet-stream"):
                self.content = content
                self.media_type = media_type
        resp_mod.Response = Response
        resp_mod.JSONResponse = Response
        sys.modules["fastapi.responses"] = resp_mod

    if "pydantic" not in sys.modules:
        pyd_mod = types.ModuleType("pydantic")
        class FieldInfo:
            def __init__(self, default=..., **constraints):
                self.default = default
                self.constraints = constraints
        def Field(default=..., **constraints):
            return FieldInfo(default=default, **constraints)
        class BaseModel:
            def __init__(self, **kwargs):
                cls = type(self)
                ann = getattr(cls, "__annotations__", {})
                for name in ann:
                    default_val = getattr(cls, name, ...)
                    if isinstance(default_val, FieldInfo):
                        val = kwargs.get(name, default_val.default)
                    elif default_val is not ...:
                        val = kwargs.get(name, default_val)
                    else:
                        if name not in kwargs:
                            raise ValueError(f"Missing required field: {name}")
                        val = kwargs[name]
                    setattr(self, name, val)
        pyd_mod.BaseModel = BaseModel
        pyd_mod.Field = Field
        pyd_mod.FieldInfo = FieldInfo
        sys.modules["pydantic"] = pyd_mod

install_stubs()

def load_higgs_module(mod_name="higgs_studio_server_test"):
    spec = importlib.util.spec_from_file_location(mod_name, ${JSON.stringify(HIGGS_SERVER_PY)})
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
`;
  const fullCode = `${preamble}\n${snippet}\n`;
  return execFileSync(PYTHON_EXE, ['-c', fullCode], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
}

// ============================================================================
// AUD-965: NaN / Inf float samples in encode_pcm16_wav
// ============================================================================

test('AUD-965: encode_pcm16_wav clamps NaN and Inf samples to silence instead of raising ValueError', () => {
  const out = runHiggsPythonSnippet(`
mod = load_higgs_module("higgs_aud965")
samples = (ctypes.c_float * 7)(
    float("nan"),
    float("inf"),
    float("-inf"),
    1.5,
    -1.5,
    0.5,
    -0.5,
)
wav = mod.encode_pcm16_wav(samples, 7, 24000, 1)
assert wav[:4] == b"RIFF" and wav[8:12] == b"WAVE"
pcm = list(struct.unpack("<7h", wav[44:]))
assert pcm[0] == 0, f"NaN should map to 0, got {pcm[0]}"
assert pcm[1] == 0, f"+Inf should map to 0, got {pcm[1]}"
assert pcm[2] == 0, f"-Inf should map to 0, got {pcm[2]}"
assert pcm[3] == 32767, f"1.5 should clamp to 32767, got {pcm[3]}"
assert pcm[4] == -32767, f"-1.5 should clamp to -32767, got {pcm[4]}"
assert pcm[5] == 16384, f"0.5 should map to 16384, got {pcm[5]}"
assert pcm[6] == -16384, f"-0.5 should map to -16384, got {pcm[6]}"
print(json.dumps({"ok": True, "pcm": pcm}))
`);
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.pcm, [0, 0, 0, 32767, -32767, 16384, -16384]);
});

// ============================================================================
// AUD-966: Native handle and DLL directory handle lifecycle in start()/stop()/lifespan()
// ============================================================================

test('AUD-966: HiggsEngineRuntime rolls back native handle + DLL handles on startup failure and isolates stop() cleanup', () => {
  const out = runHiggsPythonSnippet(`
mod = load_higgs_module("higgs_aud966")

class FakeDllDirHandle:
    def __init__(self, log_list, fail_close=False):
        self.log = log_list
        self.fail_close = fail_close
        self.closed = False
    def close(self):
        self.closed = True
        self.log.append("dll_dir.close")
        if self.fail_close:
            raise OSError("simulated close error")

class FakeCdll:
    def __init__(self, events, load_status=0, info_raises=False, unload_raises=False):
        self.events = events
        self._load_status = load_status
        self._info_raises = info_raises
        self._unload_raises = unload_raises
        self.audiocpp_create = self._make_fn("create", lambda: 0x1234)
        self.audiocpp_destroy = self._make_fn("destroy", lambda h: self.events.append(("destroy", h.value)))
        self.audiocpp_load_model = self._make_fn("load", lambda *a: self._load_status)
        def _unload(h):
            self.events.append(("unload", h.value))
            if self._unload_raises:
                raise RuntimeError("unload exploded")
        self.audiocpp_unload_model = self._make_fn("unload", _unload)
        self.audiocpp_is_model_loaded = self._make_fn("is_loaded", lambda h: True)
        self.audiocpp_generate_tts = self._make_fn("tts", lambda *a: 0)
        self.audiocpp_generate_voice_clone = self._make_fn("clone", lambda *a: 0)
        self.audiocpp_free_result = self._make_fn("free", lambda *a: None)
        self.audiocpp_last_error = self._make_fn("last_error", lambda h: b"mock load fail")
        def _info(h, ptr):
            if self._info_raises:
                raise RuntimeError("info exploded")
            return 1
        self.audiocpp_get_model_info = self._make_fn("info", _info)

    def _make_fn(self, name, impl):
        class Fn:
            def __call__(self, *args):
                return impl(*args)
        fn = Fn()
        fn.argtypes = []
        fn.restype = None
        return fn

with tempfile.TemporaryDirectory() as td:
    eng_dir = Path(td) / "engine"
    mdl_dir = Path(td) / "model"
    eng_dir.mkdir()
    mdl_dir.mkdir()

    # Case 1: missing audiocpp_engine.dll must fail BEFORE os.add_dll_directory is called
    add_calls = []
    orig_add_dll = getattr(os, "add_dll_directory", None)
    orig_cdll = ctypes.CDLL
    orig_path = os.environ.get("PATH", "")
    try:
        os.add_dll_directory = lambda p: (add_calls.append(p), FakeDllDirHandle(add_calls))[1]
        rt1 = mod.HiggsEngineRuntime(eng_dir, mdl_dir)
        try:
            rt1.start()
            raise AssertionError("Expected RuntimeError for missing DLL")
        except RuntimeError as exc:
            assert "audiocpp_engine.dll not found" in str(exc)
        assert add_calls == [], f"os.add_dll_directory must not be called before dll_path.is_file(), got {add_calls}"
        assert rt1.dll_handles == []

        # Create dummy DLL file for Cases 2-4
        (eng_dir / "audiocpp_engine.dll").write_bytes(b"MZ")

        # Case 2: audiocpp_load_model returns non-zero -> destroy handle + close dll_handles
        events2 = []
        ctypes.CDLL = lambda p: FakeCdll(events2, load_status=-2)
        os.add_dll_directory = lambda p: FakeDllDirHandle(events2)
        rt2 = mod.HiggsEngineRuntime(eng_dir, mdl_dir)
        try:
            rt2.start()
            raise AssertionError("Expected RuntimeError on load_model failure")
        except RuntimeError as exc:
            assert "audiocpp_load_model failed" in str(exc)
        assert ("destroy", 0x1234) in events2, f"Expected destroy on rollback, got {events2}"
        assert "dll_dir.close" in events2, f"Expected dll_dir.close on rollback, got {events2}"
        assert rt2.handle is None and rt2.lib is None and rt2.loaded is False and rt2.dll_handles == []

        # Case 3: audiocpp_get_model_info throws after load -> unload + destroy + dll_dir.close
        events3 = []
        ctypes.CDLL = lambda p: FakeCdll(events3, load_status=0, info_raises=True)
        os.add_dll_directory = lambda p: FakeDllDirHandle(events3)
        rt3 = mod.HiggsEngineRuntime(eng_dir, mdl_dir)
        try:
            rt3.start()
            raise AssertionError("Expected RuntimeError from get_model_info")
        except RuntimeError as exc:
            assert "info exploded" in str(exc)
        assert ("unload", 0x1234) in events3
        assert ("destroy", 0x1234) in events3
        assert "dll_dir.close" in events3
        assert rt3.handle is None and rt3.loaded is False and rt3.dll_handles == []

        # Case 4: stop() when audiocpp_unload_model throws -> destroy + dll_dir.close still execute + warning logged
        events4 = []
        ctypes.CDLL = lambda p: FakeCdll(events4, load_status=0, unload_raises=True)
        os.add_dll_directory = lambda p: FakeDllDirHandle(events4)
        rt4 = mod.HiggsEngineRuntime(eng_dir, mdl_dir)
        rt4.start()
        assert rt4.loaded is True and len(rt4.dll_handles) == 1
        logged = []
        class CaptureHandler(logging.Handler):
            def emit(self, record):
                logged.append(record.getMessage())
        h = CaptureHandler()
        mod.logger.addHandler(h)
        try:
            rt4.stop()
        finally:
            mod.logger.removeHandler(h)
        assert ("unload", 0x1234) in events4
        assert ("destroy", 0x1234) in events4, f"destroy must still run when unload throws, got {events4}"
        assert "dll_dir.close" in events4, f"dll_dir.close must run in stop(), got {events4}"
        assert any("audiocpp_unload_model failed" in msg for msg in logged), f"Expected warning log, got {logged}"
        assert rt4.handle is None and rt4.lib is None and rt4.loaded is False and rt4.dll_handles == []

        # Case 5: lifespan calls RUNTIME.stop() in finally even when RUNTIME.start() raises
        lifespan_calls = []
        class FakeRuntime:
            def start(self):
                lifespan_calls.append("start")
                raise RuntimeError("boom on start")
            def stop(self):
                lifespan_calls.append("stop")
        orig_runtime = mod.RUNTIME
        mod.RUNTIME = FakeRuntime()
        try:
            async def run_lifespan():
                async with mod.lifespan(mod.app):
                    lifespan_calls.append("yielded")
            try:
                asyncio.run(run_lifespan())
                raise AssertionError("Expected boom on start")
            except RuntimeError as exc:
                assert "boom on start" in str(exc)
        finally:
            mod.RUNTIME = orig_runtime
        assert lifespan_calls == ["start", "stop"], f"lifespan must run stop() on start() failure, got {lifespan_calls}"
    finally:
        if orig_add_dll is not None:
            os.add_dll_directory = orig_add_dll
        elif hasattr(os, "add_dll_directory"):
            delattr(os, "add_dll_directory")
        ctypes.CDLL = orig_cdll
        os.environ["PATH"] = orig_path

print(json.dumps({"ok": True}))
`);
  assert.equal(JSON.parse(out.trim()).ok, true);
});

// ============================================================================
// AUD-969: Constant-time Bearer auth + non-loopback bind guard
// ============================================================================

test('AUD-969: verify_auth uses hmac.compare_digest with case-insensitive Bearer parsing and validate_bind_security blocks unauthenticated non-loopback binding', () => {
  const out = runHiggsPythonSnippet(`
mod = load_higgs_module("higgs_aud969")
mod.REQUIRED_API_KEY = "super-secret-token-42"

compare_calls = []
orig_compare = mod.hmac.compare_digest
def spy_compare(a, b):
    compare_calls.append((a, b))
    return orig_compare(a, b)
mod.hmac.compare_digest = spy_compare
try:
    # Valid Bearer tokens (case-insensitive scheme)
    mod.verify_auth("Bearer super-secret-token-42")
    mod.verify_auth("bearer super-secret-token-42")
    mod.verify_auth("BEARER   super-secret-token-42")
    assert len(compare_calls) == 3, f"Expected 3 hmac.compare_digest calls, got {len(compare_calls)}"

    # Invalid headers must raise HTTPException(401)
    for bad in [None, "", "Bearer", "Basic super-secret-token-42", "Bearer wrong", "Bearer super-secret-token-42 extra", "Bearer ключ"]:
        try:
            mod.verify_auth(bad)
            raise AssertionError(f"Expected 401 for {bad!r}")
        except mod.HTTPException as exc:
            assert exc.status_code == 401
finally:
    mod.hmac.compare_digest = orig_compare

# Loopback hosts permitted without API key
for lb in ["127.0.0.1", "127.0.0.2", "::1", "[::1]", "localhost", "LOCALHOST"]:
    assert mod.is_loopback_host(lb) is True, f"Expected loopback for {lb}"
    mod.validate_bind_security(lb, api_key="", allow_unauthenticated_network=False)

# Non-loopback hosts refused without API key and without explicit opt-in
for net_host in ["0.0.0.0", "::", "192.168.1.50", "10.0.0.2", "lan.example", ""]:
    assert mod.is_loopback_host(net_host) is False, f"Expected non-loopback for {net_host!r}"
    try:
        mod.validate_bind_security(net_host, api_key="", allow_unauthenticated_network=False)
        raise AssertionError(f"Expected RuntimeError for unauthenticated non-loopback host {net_host!r}")
    except RuntimeError as exc:
        assert "HIGGS_API_KEY" in str(exc)

# Non-loopback host allowed with API key or explicit opt-in
mod.validate_bind_security("0.0.0.0", api_key="valid-key", allow_unauthenticated_network=False)
mod.validate_bind_security("0.0.0.0", api_key="", allow_unauthenticated_network=True)

# Env flag opt-in also works
orig_opt = os.environ.get("HIGGS_ALLOW_UNAUTHENTICATED_NETWORK")
try:
    os.environ["HIGGS_ALLOW_UNAUTHENTICATED_NETWORK"] = "1"
    mod.validate_bind_security("0.0.0.0", api_key="")
finally:
    if orig_opt is None:
        os.environ.pop("HIGGS_ALLOW_UNAUTHENTICATED_NETWORK", None)
    else:
        os.environ["HIGGS_ALLOW_UNAUTHENTICATED_NETWORK"] = orig_opt

print(json.dumps({"ok": True}))
`);
  assert.equal(JSON.parse(out.trim()).ok, true);
});

// ============================================================================
// AUD-967: Sampling parameter bounds & allow_nan=False in synthesize()
// ============================================================================

test('AUD-967: SpeechRequest/VoiceCloneRequest define numeric Field bounds with allow_inf_nan=False and synthesize rejects NaN/Inf JSON', () => {
  const out = runHiggsPythonSnippet(`
mod = load_higgs_module("higgs_aud967")

for cls in (mod.SpeechRequest, mod.VoiceCloneRequest):
    if hasattr(cls, "model_fields"):
        # Real Pydantic v2
        mf = cls.model_fields
        assert mf["max_tokens"].default == 1024
        assert mf["temperature"].default == 0.85
        assert mf["top_p"].default == 0.95
        assert mf["top_k"].default == 50
        # Verify validation rejects invalid bounds and NaN/Inf
        base = {"input": "hi"} if cls is mod.SpeechRequest else {"input": "hi", "reference_audio_path": "ref.wav"}
        for bad_kwargs in [
            {"max_tokens": 0},
            {"max_tokens": -1},
            {"max_tokens": 1000000},
            {"temperature": -0.1},
            {"temperature": 2.5},
            {"temperature": float("nan")},
            {"temperature": float("inf")},
            {"top_p": 0.0},
            {"top_p": 1.5},
            {"top_p": float("nan")},
            {"top_k": -1},
            {"top_k": 5000},
        ]:
            try:
                cls(**base, **bad_kwargs)
                raise AssertionError(f"{cls.__name__} accepted invalid {bad_kwargs}")
            except Exception:
                pass
    else:
        # Stubbed pydantic: verify FieldInfo constraints directly
        mt = cls.max_tokens.constraints
        temp = cls.temperature.constraints
        tp = cls.top_p.constraints
        tk = cls.top_k.constraints
        assert mt.get("ge") == 1 and mt.get("le") == 8192, f"Bad max_tokens constraints: {mt}"
        assert temp.get("ge") == 0.0 and temp.get("le") == 2.0 and temp.get("allow_inf_nan") is False, f"Bad temperature constraints: {temp}"
        assert tp.get("gt") == 0.0 and tp.get("le") == 1.0 and tp.get("allow_inf_nan") is False, f"Bad top_p constraints: {tp}"
        assert tk.get("ge") == 0 and tk.get("le") == 1000, f"Bad top_k constraints: {tk}"

# synthesize() must reject NaN / Inf via json.dumps(..., allow_nan=False) BEFORE native calls
rt = mod.HiggsEngineRuntime(Path("."), Path("."))
for bad_opts in [{"temperature": float("nan")}, {"top_p": float("inf")}, {"temperature": float("-inf")}]:
    try:
        rt.synthesize("hello", bad_opts)
        raise AssertionError(f"Expected ValueError for non-finite options {bad_opts}")
    except ValueError:
        pass

print(json.dumps({"ok": True}))
`);
  assert.equal(JSON.parse(out.trim()).ok, true);
});

// ============================================================================
// AUD-968: response_format validation on both TTS endpoints
// ============================================================================

test('AUD-968: /v1/audio/speech and /v1/higgs/voice-clone return HTTP 400 for non-wav response_format and allow wav', () => {
  const out = runHiggsPythonSnippet(`
mod = load_higgs_module("higgs_aud968")
mod.REQUIRED_API_KEY = ""

class FakeRuntime:
    def __init__(self):
        self.calls = 0
    def synthesize(self, text, options, ref_audio_path=None, ref_text=None):
        self.calls += 1
        return b"RIFF\\x24\\x00\\x00\\x00WAVEfmt "

fake_rt = FakeRuntime()
orig_rt = mod.RUNTIME
mod.RUNTIME = fake_rt
try:
    with tempfile.TemporaryDirectory() as td:
        ref = Path(td) / "ref.wav"
        ref.write_bytes(b"RIFF")

        for bad_fmt in ["mp3", "opus", "pcm", "flac", ""]:
            try:
                mod.audio_speech(mod.SpeechRequest(input="hello", response_format=bad_fmt))
                raise AssertionError(f"audio_speech should reject {bad_fmt!r}")
            except mod.HTTPException as exc:
                assert exc.status_code == 400 and "wav" in exc.detail.lower()

            try:
                mod.voice_clone(mod.VoiceCloneRequest(input="hello", reference_audio_path=str(ref), response_format=bad_fmt))
                raise AssertionError(f"voice_clone should reject {bad_fmt!r}")
            except mod.HTTPException as exc:
                assert exc.status_code == 400 and "wav" in exc.detail.lower()

        assert fake_rt.calls == 0, "Unsupported response_format must not invoke native synthesis"

        r1 = mod.audio_speech(mod.SpeechRequest(input="hello", response_format="wav"))
        r2 = mod.audio_speech(mod.SpeechRequest(input="hello", response_format=" WAV "))
        r3 = mod.voice_clone(mod.VoiceCloneRequest(input="hello", reference_audio_path=str(ref), response_format="wav"))
        assert r1.media_type == "audio/wav" and r2.media_type == "audio/wav" and r3.media_type == "audio/wav"
        assert fake_rt.calls == 3
finally:
    mod.RUNTIME = orig_rt

print(json.dumps({"ok": True}))
`);
  assert.equal(JSON.parse(out.trim()).ok, true);
});

// ============================================================================
// AUD-975 & AUD-974: install-higgs-v3-studio.ps1 -StartServer / -Launch / uv skip
// ============================================================================

test('AUD-975 & AUD-974: install-higgs-v3-studio.ps1 checks running server before uv, reaches -Launch, and skips uv pip install when venv deps exist', async () => {
  const src = fs.readFileSync(HIGGS_INSTALL_PS1, 'utf8');
  assert.match(src, /\$serverAlreadyRunning\s*=\s*Test-HiggsStudioApi\s+-BaseUrl\s+\$startApiUrl/);
  assert.match(src, /if\s*\(\$SetupServer\s+-or\s+\(\$StartServer\s+-and\s+-not\s+\$serverAlreadyRunning\)\)/);
  assert.match(src, /import fastapi, uvicorn, pydantic/);

  if (process.platform !== 'win32') return;

  // Spin up a local stub /health server simulating an already-running Higgs Studio server
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', loaded: true, model: 'stub-q8_0' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  const { port: livePort } = healthServer.address();

  const tmpDir = mkTempDir('amr-aud974-975-');
  const fakeBinDir = path.join(tmpDir, 'fake-bin');
  const installDir = path.join(tmpDir, 'studio');
  const uvMarker = path.join(tmpDir, 'uv-called.txt');
  const launchMarker = path.join(tmpDir, 'launch-called.txt');
  fs.mkdirSync(fakeBinDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });

  // Fake Higgs Studio executable so installer treats Studio as already installed
  const fakeStudioExe = path.join(installDir, 'HiggsAudioV3Studio.exe');
  fs.writeFileSync(fakeStudioExe, 'stub', 'utf8');

  // Poisoned uv.cmd placed first in PATH — must NOT be called in AUD-975 already-running or deps-ready paths
  const fakeUvCmd = path.join(fakeBinDir, 'uv.cmd');
  fs.writeFileSync(
    fakeUvCmd,
    `@echo off\r\necho UV_CALLED > "${uvMarker}"\r\nexit /b 99\r\n`,
    'utf8'
  );

  try {
    // Case 1 (AUD-975 + AUD-974): Server already running, -StartServer -Launch (without -SetupServer)
    // Must NOT invoke uv.cmd AND MUST reach the -Launch Start-Process call!
    const harnessScript = `
$ErrorActionPreference = 'Stop'
$env:PATH = '${fakeBinDir.replace(/'/g, "''")};' + $env:PATH
function Start-Process {
  param(
    [string]$FilePath,
    [string[]]$ArgumentList,
    [string]$WorkingDirectory,
    [string]$RedirectStandardOutput,
    [string]$RedirectStandardError,
    [string]$WindowStyle,
    [switch]$PassThru
  )
  Add-Content -Path '${launchMarker.replace(/'/g, "''")}' -Value $FilePath -Encoding utf8
}
& '${HIGGS_INSTALL_PS1.replace(/'/g, "''")}' -InstallDir '${installDir.replace(/'/g, "''")}' -Port ${livePort} -StartServer -Launch
`;
    await execFileAsync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(harnessScript, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 20000, encoding: 'utf8' }
    );
    assert.equal(fs.existsSync(uvMarker), false, 'AUD-975: uv must NOT be invoked when server is already running');
    assert.equal(fs.existsSync(launchMarker), true, 'AUD-974: -Launch must execute even when server is already running');
    const launchedPath = fs.readFileSync(launchMarker, 'utf8').trim();
    assert.equal(path.resolve(launchedPath).toLowerCase(), path.resolve(fakeStudioExe).toLowerCase());

    // Case 2 (AUD-975): Server NOT running, .venv/Scripts/python.exe exists & imports succeed -> skips uv pip install!
    const deadServer = http.createServer((_req, res) => { res.writeHead(500); res.end(); });
    await new Promise((resolve) => deadServer.listen(0, '127.0.0.1', resolve));
    const { port: unusedPort } = deadServer.address();
    await new Promise((resolve) => deadServer.close(resolve));

    const venvScriptsDir = path.join(installDir, '.venv', 'Scripts');
    fs.mkdirSync(venvScriptsDir, { recursive: true });
    // Use python -m venv --without-pip so .venv\Scripts\python.exe is a genuine Python binary,
    // and provide stub fastapi/uvicorn/pydantic modules via PYTHONPATH.
    if (PYTHON_EXE) {
      const venvDir = path.join(installDir, '.venv');
      const pyStubsDir = path.join(tmpDir, 'py-stubs');
      fs.mkdirSync(pyStubsDir, { recursive: true });
      for (const m of ['fastapi.py', 'uvicorn.py', 'pydantic.py']) {
        fs.writeFileSync(path.join(pyStubsDir, m), '# test stub\n', 'utf8');
      }
      execFileSync(PYTHON_EXE, ['-m', 'venv', '--without-pip', venvDir], { windowsHide: true, timeout: 20000 });
      const serverLaunchMarker = path.join(tmpDir, 'server-launch-called.txt');
      const harnessStopped = `
$ErrorActionPreference = 'Stop'
$env:PATH = '${fakeBinDir.replace(/'/g, "''")};' + $env:PATH
$env:PYTHONPATH = '${pyStubsDir.replace(/'/g, "''")}'
function Start-Process {
  param(
    [string]$FilePath,
    [string[]]$ArgumentList,
    [string]$WorkingDirectory,
    [string]$RedirectStandardOutput,
    [string]$RedirectStandardError,
    [string]$WindowStyle,
    [switch]$PassThru
  )
  Add-Content -Path '${serverLaunchMarker.replace(/'/g, "''")}' -Value $FilePath -Encoding utf8
  return [PSCustomObject]@{ Id = 999999; HasExited = $true; ExitCode = 0 }
}
$caught = $false
try {
  & '${HIGGS_INSTALL_PS1.replace(/'/g, "''")}' -InstallDir '${installDir.replace(/'/g, "''")}' -Port ${unusedPort} -StartServer
} catch {
  # Expected: stubbed Start-Process returns HasExited=$true so polling throws after launch attempt
  if ($_.Exception.Message -notmatch 'exit=0') { throw }
  $caught = $true
}
if (-not $caught) { throw 'Expected server start exit check to run' }
exit 0
`;
      await execFileAsync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(harnessStopped, 'utf16le').toString('base64')],
        { windowsHide: true, timeout: 25000, encoding: 'utf8' }
      );
      assert.equal(
        fs.existsSync(uvMarker),
        false,
        'AUD-975: uv pip install must be skipped when .venv Python already imports fastapi/uvicorn/pydantic'
      );
      assert.equal(
        fs.existsSync(serverLaunchMarker),
        true,
        'AUD-975: script should proceed directly to starting server when venv deps are already present'
      );
    }
  } finally {
    await new Promise((resolve) => healthServer.close(resolve));
    rmTempDir(tmpDir);
  }
});

// ============================================================================
// AUD-979: killBrowserProc guards against already-exited processes
// ============================================================================

test('AUD-979: killBrowserProc skips taskkill and proc.kill when child process already exited or terminated by signal', async () => {
  // 1. Real ChildProcess that exits naturally
  const exitedChild = spawn(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  await new Promise((resolve) => exitedChild.once('exit', resolve));
  assert.equal(exitedChild.exitCode, 0);
  assert.ok(exitedChild.pid > 0);

  const taskkillCalls = [];
  let killMethodCalls = 0;
  const origKill = exitedChild.kill.bind(exitedChild);
  exitedChild.kill = (...args) => {
    killMethodCalls += 1;
    return origKill(...args);
  };

  killBrowserProc(exitedChild, {
    platform: 'win32',
    execFileSync: (...args) => taskkillCalls.push(args),
  });
  assert.equal(taskkillCalls.length, 0, 'taskkill must NOT run on an already-exited ChildProcess');
  assert.equal(killMethodCalls, 0, 'proc.kill must NOT run on an already-exited ChildProcess');

  // 2. Process terminated by signal (exitCode === null, signalCode === 'SIGTERM')
  let sigKillCalls = 0;
  killBrowserProc(
    {
      pid: 54321,
      exitCode: null,
      signalCode: 'SIGTERM',
      killed: false,
      kill: () => { sigKillCalls += 1; },
    },
    {
      platform: 'win32',
      execFileSync: (...args) => taskkillCalls.push(args),
    }
  );
  assert.equal(taskkillCalls.length, 0, 'taskkill must NOT run when signalCode is set');
  assert.equal(sigKillCalls, 0, 'proc.kill must NOT run when signalCode is set');

  // 3. Live process (exitCode === null, signalCode === null) SHOULD be killed
  let liveKillCalls = 0;
  killBrowserProc(
    {
      pid: 54322,
      exitCode: null,
      signalCode: null,
      killed: false,
      kill: () => { liveKillCalls += 1; },
    },
    {
      platform: 'win32',
      execFileSync: (...args) => taskkillCalls.push(args),
    }
  );
  assert.equal(taskkillCalls.length, 1, 'taskkill must run for a still-alive process on win32');
  assert.equal(taskkillCalls[0][0], 'taskkill');
  assert.deepEqual(taskkillCalls[0][1], ['/PID', '54322', '/T', '/F']);
  assert.equal(liveKillCalls, 1, 'proc.kill must run for a still-alive process');
});

// ============================================================================
// AUD-978: runContour6LiveCdp closes knowledgeHub before removing tmpDir
// ============================================================================

test('AUD-978: runContour6LiveCdp closes SQLite knowledgeHub handle before removing tmpDir so temp dir is cleanly deleted', async () => {
  let capturedTmpDir = '';
  const callOrder = [];

  const res = await runContour6LiveCdp('', {
    findBrowserExecutable: () => 'C:\\fake-browser.exe',
    startSidecarPanel: async () => {
      capturedTmpDir = path.dirname(process.env.TUNNEL_CACHE_DIR);
      // Open the real process-wide SQLite knowledgeHub against <tmpDir>/cache in WAL mode
      knowledgeHub.close();
      knowledgeHub.getStats();
      const dbFile = path.join(process.env.TUNNEL_CACHE_DIR, 'tunnel-knowledge.sqlite');
      assert.equal(fs.existsSync(dbFile), true, 'Expected real SQLite knowledgeHub DB to be opened inside tmpDir');
      return {
        port: 49999,
        close: async () => {
          callOrder.push('app.close');
        },
      };
    },
    launchBrowserCdp: async () => {
      throw new Error('simulated_cdp_launch_abort');
    },
    gpuSharedMod: {
      destroyOllamaKeepAliveAgents: () => {
        callOrder.push('ollama.destroy');
      },
    },
    cpuMod: {
      shutdownCpuPool: async () => {
        callOrder.push('cpu.shutdown');
      },
    },
    knowledgeHubMod: {
      knowledgeHub: {
        close: () => {
          callOrder.push('knowledgeHub.close');
          knowledgeHub.close();
        },
      },
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error, /simulated_cdp_launch_abort/);
  assert.ok(capturedTmpDir, 'tmpDir should have been created');
  assert.ok(callOrder.includes('knowledgeHub.close'), `Expected knowledgeHub.close() in finally, got ${JSON.stringify(callOrder)}`);
  assert.ok(
    callOrder.indexOf('app.close') < callOrder.indexOf('knowledgeHub.close'),
    `Expected knowledgeHub.close() after app.close(), got ${JSON.stringify(callOrder)}`
  );
  assert.equal(
    fs.existsSync(capturedTmpDir),
    false,
    `tmpDir (${capturedTmpDir}) must be deleted without Windows SQLite EBUSY leak`
  );
});

// ============================================================================
// AUD-980: CLI summary omits undefined GPU metrics on failed Contour 5 runs
// ============================================================================

test('AUD-980: formatMegaDiagnosticSummary omits undefined metrics on failed Contour 5 runs and preserves full metrics on pass', async () => {
  // Real Contour 5 failure when Ollama is offline
  const c5Offline = await runContour5LiveGpu({
    gpuMod: {
      getGpuStatusSnapshot: async () => ({
        ollama: { running: false },
        hardware: { name: 'NVIDIA GeForce RTX 5060 Ti' },
      }),
      embedTexts: async () => ({ ok: false }),
      peekWarmSemanticSkills: async () => ({ semanticSkills: [] }),
      distillText: async () => ({ ok: false }),
      destroyOllamaKeepAliveAgents: () => {},
    },
    cpuMod: {
      runCpuBatch: async () => [],
      shutdownCpuPool: async () => {},
    },
  });
  assert.equal(c5Offline.ok, false);
  assert.equal(c5Offline.gpuName, 'NVIDIA GeForce RTX 5060 Ti');
  assert.equal(c5Offline.embedMs, undefined);

  const failSummary = formatMegaDiagnosticSummary(
    {
      ok: false,
      totalElapsedMs: c5Offline.elapsedMs,
      contours: [
        {
          id: 'contour_5_live_gpu',
          name: 'Live RTX GPU + Ollama + CPU Worker Pool',
          ...c5Offline,
        },
      ],
    },
    '4.12.8'
  );
  assert.match(failSummary, /GPU: NVIDIA GeForce RTX 5060 Ti/);
  assert.doesNotMatch(failSummary, /\bundefined\b/, `Summary must never contain 'undefined':\n${failSummary}`);
  assert.doesNotMatch(failSummary, /Embed:/);
  assert.doesNotMatch(failSummary, /Distill:/);
  assert.doesNotMatch(failSummary, /CPU batch:/);

  // Full pass summary preserves complete GPU benchmark line
  const passSummary = formatMegaDiagnosticSummary(
    {
      ok: true,
      totalElapsedMs: 420,
      contours: [
        {
          id: 'contour_5_live_gpu',
          name: 'Live RTX GPU + Ollama + CPU Worker Pool',
          ok: true,
          elapsedMs: 420,
          gpuName: 'NVIDIA GeForce RTX 5060 Ti',
          embedMs: 14,
          embedDim: 2560,
          distillMs: 310,
          distillChars: '1900->210',
          cpuBatchItems: 26,
        },
      ],
    },
    '4.12.8'
  );
  assert.match(
    passSummary,
    /GPU: NVIDIA GeForce RTX 5060 Ti \| Embed: 14ms \(2560d\) \| Distill: 310ms \(1900->210\) \| CPU batch: 26/
  );
});
