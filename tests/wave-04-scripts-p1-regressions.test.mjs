/**
 * @file wave-04-scripts-p1-regressions.test.mjs
 * @description Focused regression tests for wave-04-scripts P1 findings:
 *   - AUD-964: scripts/higgs-studio-server.py validates reference_audio_path against UNC/SMB SSRF,
 *              Windows device/NT paths, NUL/ADS/reserved names, audio extension allowlist,
 *              top-down symlink/NTFS-junction traversal (Python 3.11+ compatible), and HIGGS_REF_AUDIO_DIR containment
 *   - AUD-973: scripts/install-higgs-v3-studio.ps1 Test-HiggsStudioApi requires JSON object with loaded === true
 *              and rejects loading/starting/initializing/error/unhealthy or non-object /health responses
 *   - AUD-970: scripts/install-higgs-v3-studio.ps1 Invoke-ResumableDownload stages into .part,
 *              retries cleanly without -C - on corrupt resume, deletes .part on SHA-256 failure,
 *              and atomically moves to live destination only after SHA-256 verification
 *   - AUD-972: scripts/install-higgs-v3-studio.ps1 -StopServer verifies Win32_Process identity before Stop-Process
 *              and startup early-exit cleans up leaked higgs-server.pid
 *   - AUD-971: scripts/install-higgs-v3-studio.ps1 enforces HTTPS-only manifest/download URLs and passes
 *              --proto =https --proto-redir =https -- to every curl.exe invocation
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

const execFileAsync = promisify(execFile);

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

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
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

function runHiggsPythonSnippet(snippet) {
  assert.ok(PYTHON_EXE, 'Python 3 executable must be available to run higgs-studio-server.py regression tests');
  const preamble = `
import importlib.util, json, os, stat, subprocess, sys, tempfile, types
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
        sys.modules["fastapi"] = fa_mod

        resp_mod = types.ModuleType("fastapi.responses")
        class Response:
            def __init__(self, content=b"", media_type=""):
                self.content = content
                self.media_type = media_type
        resp_mod.Response = Response
        sys.modules["fastapi.responses"] = resp_mod

    if "pydantic" not in sys.modules:
        pd_mod = types.ModuleType("pydantic")
        class FieldInfo:
            def __init__(self, default=None, **constraints):
                self.default = default
                self.constraints = constraints
        def Field(default=None, **constraints):
            return FieldInfo(default=default, **constraints)
        class BaseModel:
            def __init__(self, **kwargs):
                for cls in reversed(type(self).__mro__):
                    for k, v in cls.__dict__.items():
                        if not k.startswith("_") and not callable(v):
                            setattr(self, k, v.default if isinstance(v, FieldInfo) else v)
                for k, v in kwargs.items():
                    setattr(self, k, v)
        pd_mod.BaseModel = BaseModel
        pd_mod.Field = Field
        sys.modules["pydantic"] = pd_mod

def load_higgs_module(mod_name="higgs_studio_server_w4"):
    install_stubs()
    spec = importlib.util.spec_from_file_location(mod_name, ${JSON.stringify(HIGGS_SERVER_PY)})
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
`;
  const script = `${preamble}\n${snippet}\n`;
  return execFileSync(PYTHON_EXE, ['-c', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
    env: { ...process.env, PYTHONUTF8: '1' },
  });
}

async function runPowerShellEncoded(scriptText, timeout = 25000) {
  const encoded = Buffer.from(scriptText, 'utf16le').toString('base64');
  const cleanEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'psmodulepath') continue;
    cleanEnv[k] = v;
  }
  return execFileAsync(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { windowsHide: true, timeout, encoding: 'utf8', env: cleanEnv },
  );
}

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// ============================================================================
// AUD-964: scripts/higgs-studio-server.py reference_audio_path hardening
// ============================================================================

test('AUD-964: rejects UNC, Windows device/NT paths, NUL/ADS/reserved names, and disallowed extensions before any filesystem I/O', () => {
  const out = runHiggsPythonSnippet(`
mod = load_higgs_module("higgs_aud964_syntax")
mod.REQUIRED_API_KEY = ""
mod.REF_AUDIO_DIR = ""
mod.BIND_HOST = "127.0.0.1"

lstat_calls = []
orig_lstat = mod.os.lstat
def spy_lstat(p, *a, **kw):
    lstat_calls.append(str(p))
    return orig_lstat(p, *a, **kw)

class FakeRuntime:
    def __init__(self):
        self.calls = 0
    def synthesize(self, text, options, ref_audio_path=None, ref_text=None):
        self.calls += 1
        return b"RIFF\\x24\\x00\\x00\\x00WAVEfmt "

fake_rt = FakeRuntime()
orig_rt = mod.RUNTIME
mod.RUNTIME = fake_rt
mod.os.lstat = spy_lstat
try:
    bad_paths = [
        r"\\\\attacker\\share\\voice.wav",
        "//attacker/share/voice.wav",
        r"\\/attacker\\share\\voice.wav",
        r"/\\attacker/share/voice.wav",
        r"\\\\.\\C:\\voice.wav",
        r"\\\\?\\C:\\voice.wav",
        r"\\\\?\\UNC\\attacker\\share\\voice.wav",
        r"\\??\\C:\\voice.wav",
        r"\\??\\UNC\\attacker\\share\\voice.wav",
        r"\\\\.\\pipe\\audio.wav",
        r"C:\\allowed\\voice.wav\\x00.mp3".replace("\\\\x00", "\\x00"),
        "C:\\\\allowed\\\\voice.wav\\n",
        r"C:\\allowed\\voice.wav:hidden",
        r"C:\\allowed\\voice.wav::$DATA",
        r"C:relative.wav",
        r"C:\\allowed\\NUL.wav",
        r"C:\\allowed\\CON.mp3",
        r"C:\\allowed\\COM1.flac",
        r"C:\\allowed\\LPT1.ogg",
        r"C:\\allowed\\voice.wav.",
        r"C:\\Windows\\win.ini",
        r"C:\\allowed\\secret.txt",
        r"C:\\allowed\\.env",
        r"C:\\allowed\\noext",
        r"C:\\allowed\\.wav",
        "C:\\\\allowed\\\\dir.wav\\\\",
    ]
    for bad in bad_paths:
        try:
            mod.voice_clone(mod.VoiceCloneRequest(input="hello", reference_audio_path=bad))
            raise AssertionError(f"Expected 400 for {bad!r}")
        except mod.HTTPException as exc:
            assert exc.status_code == 400, f"Expected 400 for {bad!r}, got {exc.status_code}"

    assert lstat_calls == [], f"Unsafe paths must be rejected BEFORE any os.lstat() call, got {lstat_calls}"
    assert fake_rt.calls == 0, "Native synthesize must never be called for rejected paths"
finally:
    mod.os.lstat = orig_lstat
    mod.RUNTIME = orig_rt

print(json.dumps({"ok": True}))
`);
  assert.equal(JSON.parse(out.trim()).ok, true);
});

test('AUD-964: enforces HIGGS_REF_AUDIO_DIR containment, non-loopback requirement, and uniform non-oracle 400 errors', () => {
  const out = runHiggsPythonSnippet(`
mod = load_higgs_module("higgs_aud964_root")
mod.REQUIRED_API_KEY = ""

class FakeRuntime:
    def __init__(self):
        self.seen_paths = []
    def synthesize(self, text, options, ref_audio_path=None, ref_text=None):
        self.seen_paths.append(ref_audio_path)
        return b"RIFF\\x24\\x00\\x00\\x00WAVEfmt "

fake_rt = FakeRuntime()
orig_rt = mod.RUNTIME
mod.RUNTIME = fake_rt
orig_env_dir = os.environ.pop("HIGGS_REF_AUDIO_DIR", None)
orig_env_host = os.environ.pop("HIGGS_HOST", None)

try:
    with tempfile.TemporaryDirectory() as td:
        base = Path(td)
        allowed = base / "voices"
        sibling = base / "voices_evil"
        sub = allowed / "ru"
        sub.mkdir(parents=True)
        sibling.mkdir(parents=True)

        ok_wav = allowed / "speaker.wav"
        ok_flac = sub / "alt.FLAC"
        outside_exists = sibling / "secret.wav"
        outside_missing = sibling / "does_not_exist.wav"
        dir_named_wav = allowed / "folder.wav"
        dir_named_wav.mkdir()

        ok_wav.write_bytes(b"RIFF")
        ok_flac.write_bytes(b"fLaC")
        outside_exists.write_bytes(b"RIFF")

        # 1. Non-loopback host WITHOUT HIGGS_REF_AUDIO_DIR must be refused before filesystem access
        mod.REF_AUDIO_DIR = ""
        mod.BIND_HOST = "0.0.0.0"
        try:
            mod.voice_clone(mod.VoiceCloneRequest(input="hello", reference_audio_path=str(ok_wav)))
            raise AssertionError("Non-loopback without HIGGS_REF_AUDIO_DIR must fail")
        except mod.HTTPException as exc:
            assert exc.status_code == 400 and "HIGGS_REF_AUDIO_DIR" in exc.detail

        # 2. Configure HIGGS_REF_AUDIO_DIR -> accepts valid files inside root (absolute & relative)
        os.environ["HIGGS_REF_AUDIO_DIR"] = str(allowed)
        r1 = mod.voice_clone(mod.VoiceCloneRequest(input="hello", reference_audio_path=str(ok_wav)))
        r2 = mod.voice_clone(mod.VoiceCloneRequest(input="hello", reference_audio_path="ru/alt.FLAC"))
        assert r1.media_type == "audio/wav" and r2.media_type == "audio/wav"
        assert Path(fake_rt.seen_paths[0]) == ok_wav.resolve(strict=True)
        assert Path(fake_rt.seen_paths[1]) == ok_flac.resolve(strict=True)

        # 3. Outside existing, outside missing, traversal, and directory must fail with identical 400 detail (no oracle)
        details = []
        for bad_target in [
            str(outside_exists),
            str(outside_missing),
            str(allowed / ".." / "voices_evil" / "secret.wav"),
            "../voices_evil/secret.wav",
            str(dir_named_wav),
        ]:
            try:
                mod.voice_clone(mod.VoiceCloneRequest(input="hello", reference_audio_path=bad_target))
                raise AssertionError(f"Expected 400 for {bad_target}")
            except mod.HTTPException as exc:
                assert exc.status_code == 400
                details.append(exc.detail)
        assert len(set(details)) == 1, f"Expected uniform non-oracle error message, got {details}"
finally:
    mod.RUNTIME = orig_rt
    if orig_env_dir is not None:
        os.environ["HIGGS_REF_AUDIO_DIR"] = orig_env_dir
    else:
        os.environ.pop("HIGGS_REF_AUDIO_DIR", None)
    if orig_env_host is not None:
        os.environ["HIGGS_HOST"] = orig_env_host
    else:
        os.environ.pop("HIGGS_HOST", None)

print(json.dumps({"ok": True}))
`);
  assert.equal(JSON.parse(out.trim()).ok, true);
});

test('AUD-964: top-down reparse traversal stops at parent junction before child lstat (zero SMB), works without Python 3.12 os.path.isjunction, and handles real NTFS junctions & loops', () => {
  const out = runHiggsPythonSnippet(`
mod = load_higgs_module("higgs_aud964_reparse")
mod.REQUIRED_API_KEY = ""
mod.BIND_HOST = "127.0.0.1"
orig_env_dir = os.environ.pop("HIGGS_REF_AUDIO_DIR", None)

with tempfile.TemporaryDirectory() as td:
    root = Path(td).resolve()
    allowed = root / "allowed"
    allowed_sub = allowed / "inside"
    outside = root / "outside"
    allowed_sub.mkdir(parents=True)
    outside.mkdir(parents=True)

    inside_wav = allowed_sub / "ok.wav"
    inside_wav.write_bytes(b"RIFF")
    outside_wav = outside / "escape.wav"
    outside_wav.write_bytes(b"RIFF")
    secret_txt = allowed / "secret.txt"
    secret_txt.write_text("top-secret", encoding="utf-8")

    # 1. Simulate Python 3.11 (no os.path.isjunction) + parent junction pointing to UNC/Volume/NT-UNC:
    #    Verify TOP-DOWN traversal stops at the parent junction and NEVER calls os.lstat on child segments!
    junc_sim = allowed / "smb_junc"
    junc_sim_norm = os.path.normcase(os.path.normpath(str(junc_sim)))
    child_path = junc_sim / "nested" / "evil.wav"

    class FakeJunctionStat:
        st_mode = stat.S_IFDIR | 0o755  # S_ISLNK is False, just like Python 3.11 NTFS junction!
        st_file_attributes = 0x410      # FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY
        st_reparse_tag = 0xA0000003     # IO_REPARSE_TAG_MOUNT_POINT

    class FakeDfsStat:
        st_mode = stat.S_IFDIR | 0o755
        st_file_attributes = 0x410
        st_reparse_tag = 0x8000000A     # IO_REPARSE_TAG_DFS

    class FakeSymlinkFileStat:
        st_mode = stat.S_IFLNK | 0o777
        st_file_attributes = 0x420
        st_reparse_tag = 0xA000000C     # IO_REPARSE_TAG_SYMLINK

    orig_lstat = mod.os.lstat
    orig_readlink = mod.os.readlink
    had_isjunction = hasattr(mod.os.path, "isjunction")
    orig_isjunction = getattr(mod.os.path, "isjunction", None)

    try:
        # Remove os.path.isjunction to prove Python 3.11 compatibility!
        if had_isjunction:
            delattr(mod.os.path, "isjunction")

        for malicious_target in [
            r"\\\\?\\UNC\\attacker.local\\share",
            r"\\??\\UNC\\attacker.local\\share",
            r"\\\\attacker.local\\share",
            r"\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\audio",
            r"\\\\.\\pipe\\evil",
        ]:
            seen_lstats = []
            def mock_lstat_smb(p, *a, **kw):
                norm = os.path.normcase(os.path.normpath(str(p)))
                seen_lstats.append(norm)
                if norm == junc_sim_norm:
                    return FakeJunctionStat()
                if norm.startswith(junc_sim_norm + os.sep):
                    raise AssertionError(f"SMB TRIGGERED: lstat descended below parent junction to {p}!")
                return orig_lstat(p, *a, **kw)

            def mock_readlink_smb(p):
                if os.path.normcase(os.path.normpath(str(p))) == junc_sim_norm:
                    return malicious_target
                return orig_readlink(p)

            mod.os.lstat = mock_lstat_smb
            mod.os.readlink = mock_readlink_smb
            try:
                mod.validate_reference_audio_path(str(child_path), allowed_root=allowed)
                raise AssertionError(f"Expected rejection for junction target {malicious_target!r}")
            except mod.HTTPException as exc:
                assert exc.status_code == 400
            assert junc_sim_norm in seen_lstats, f"Parent junction must be inspected, got {seen_lstats}"
            assert not any(s.startswith(junc_sim_norm + os.sep) for s in seen_lstats), f"Descended past junction: {seen_lstats}"

        # 2. Remote DFS reparse point must fail closed before descending
        seen_dfs = []
        def mock_lstat_dfs(p, *a, **kw):
            norm = os.path.normcase(os.path.normpath(str(p)))
            seen_dfs.append(norm)
            if norm == junc_sim_norm:
                return FakeDfsStat()
            if norm.startswith(junc_sim_norm + os.sep):
                raise AssertionError(f"Descended below DFS reparse point: {p}")
            return orig_lstat(p, *a, **kw)
        mod.os.lstat = mock_lstat_dfs
        mod.os.readlink = orig_readlink
        try:
            mod.validate_reference_audio_path(str(child_path), allowed_root=allowed)
            raise AssertionError("Expected DFS reparse point to be rejected")
        except mod.HTTPException as exc:
            assert exc.status_code == 400

        # 3. Symlink loop (j1 -> j2 -> j1) must terminate cleanly with HTTP 400
        j1 = allowed / "loop1"
        j2 = allowed / "loop2"
        j1_n = os.path.normcase(os.path.normpath(str(j1)))
        j2_n = os.path.normcase(os.path.normpath(str(j2)))
        def mock_lstat_loop(p, *a, **kw):
            norm = os.path.normcase(os.path.normpath(str(p)))
            if norm in (j1_n, j2_n):
                return FakeJunctionStat()
            return orig_lstat(p, *a, **kw)
        def mock_readlink_loop(p):
            norm = os.path.normcase(os.path.normpath(str(p)))
            if norm == j1_n:
                return "\\\\\\\\?\\\\" + str(j2)
            if norm == j2_n:
                return "\\\\\\\\?\\\\" + str(j1)
            return orig_readlink(p)
        mod.os.lstat = mock_lstat_loop
        mod.os.readlink = mock_readlink_loop
        try:
            mod.validate_reference_audio_path(str(j1 / "a.wav"), allowed_root=allowed)
            raise AssertionError("Expected loop to raise HTTPException(400)")
        except mod.HTTPException as exc:
            assert exc.status_code == 400

        # 4. File symlink fake.wav -> secret.txt must be rejected by post-resolve extension check
        fake_wav = allowed / "fake.wav"
        fake_wav_n = os.path.normcase(os.path.normpath(str(fake_wav)))
        def mock_lstat_ext(p, *a, **kw):
            if os.path.normcase(os.path.normpath(str(p))) == fake_wav_n:
                return FakeSymlinkFileStat()
            return orig_lstat(p, *a, **kw)
        def mock_readlink_ext(p):
            if os.path.normcase(os.path.normpath(str(p))) == fake_wav_n:
                return str(secret_txt)
            return orig_readlink(p)
        mod.os.lstat = mock_lstat_ext
        mod.os.readlink = mock_readlink_ext
        try:
            mod.validate_reference_audio_path(str(fake_wav), allowed_root=allowed)
            raise AssertionError("Expected .wav symlink to .txt to be rejected")
        except mod.HTTPException as exc:
            assert exc.status_code == 400

        # 5. Real Windows NTFS junctions (with os.path.isjunction STILL deleted to prove Python 3.11 behavior!)
        mod.os.lstat = orig_lstat
        mod.os.readlink = orig_readlink
        if os.name == "nt":
            junc_outside = allowed / "junc_escape"
            junc_inside = allowed / "junc_ok"
            subprocess.check_call(["cmd", "/c", "mklink", "/J", str(junc_outside), str(outside)], stdout=subprocess.DEVNULL)
            subprocess.check_call(["cmd", "/c", "mklink", "/J", str(junc_inside), str(allowed_sub)], stdout=subprocess.DEVNULL)
            try:
                # Escape junction to outside dir MUST be rejected
                try:
                    mod.validate_reference_audio_path(str(junc_outside / "escape.wav"), allowed_root=allowed)
                    raise AssertionError("Real NTFS junction escaping allowed_root must be rejected")
                except mod.HTTPException as exc:
                    assert exc.status_code == 400

                # Legitimate local junction inside allowed_root (os.readlink returns \\\\?\\C:\\...) MUST succeed!
                resolved_ok = mod.validate_reference_audio_path(str(junc_inside / "ok.wav"), allowed_root=allowed)
                assert resolved_ok == inside_wav.resolve(strict=True)
            finally:
                for jp in (junc_outside, junc_inside):
                    if jp.exists() or os.path.lexists(jp):
                        os.rmdir(jp)
    finally:
        mod.os.lstat = orig_lstat
        mod.os.readlink = orig_readlink
        if had_isjunction:
            setattr(mod.os.path, "isjunction", orig_isjunction)
        if orig_env_dir is not None:
            os.environ["HIGGS_REF_AUDIO_DIR"] = orig_env_dir

print(json.dumps({"ok": True}))
`);
  assert.equal(JSON.parse(out.trim()).ok, true);
});

// ============================================================================
// AUD-973: Test-HiggsStudioApi checks loaded === true and status in /health
// ============================================================================

test('AUD-973: Test-HiggsStudioApi and -CheckApi return false/exit 1 until /health reports JSON object with loaded=true and healthy status', { skip: process.platform !== 'win32' }, async () => {
  let currentMode = 'loading';
  const server = http.createServer((req, res) => {
    if (req.url !== '/health') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (currentMode === 'loading') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'loading', loaded: false, model: 'higgs-q8_0' }));
    } else if (currentMode === 'plaintext') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
    } else if (currentMode === 'unhealthy') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', loaded: true, model: 'higgs-q8_0' }));
    } else if (currentMode === 'string_true') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', loaded: 'true', model: 'higgs-q8_0' }));
    } else if (currentMode === 'ready') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', loaded: true, model: 'higgs-q8_0' }));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const tmpDir = mkTempDir('amr-aud973-');

  try {
    for (const mode of ['loading', 'plaintext', 'unhealthy', 'string_true']) {
      currentMode = mode;
      let exitCode = 0;
      try {
        await execFileAsync(
          'powershell',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HIGGS_INSTALL_PS1, '-InstallDir', tmpDir, '-Port', String(port), '-CheckApi'],
          { windowsHide: true, timeout: 15000, encoding: 'utf8' },
        );
      } catch (err) {
        exitCode = typeof err.code === 'number' ? err.code : 1;
      }
      assert.notEqual(exitCode, 0, `-CheckApi must exit non-zero for /health mode=${mode}`);
    }

    currentMode = 'ready';
    const okRes = await execFileAsync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HIGGS_INSTALL_PS1, '-InstallDir', tmpDir, '-Port', String(port), '-CheckApi'],
      { windowsHide: true, timeout: 15000, encoding: 'utf8' },
    );
    assert.match(okRes.stdout, /"loaded":true/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmTempDir(tmpDir);
  }
});

// ============================================================================
// AUD-970 & AUD-971: Invoke-ResumableDownload staging/SHA-256 + HTTPS enforcement
// ============================================================================

test('AUD-970 & AUD-971: Invoke-ResumableDownload stages into .part, retries cleanly on corrupt resume, deletes .part on SHA-256 mismatch, and enforces HTTPS + curl --proto =https', { skip: process.platform !== 'win32' }, async () => {
  const src = fs.readFileSync(HIGGS_INSTALL_PS1, 'utf8');
  const fnHttps = src.match(/function Resolve-SafeHttpsUrl\s*\{[\s\S]*?\n\}/);
  const fnJoin = src.match(/function Join-SafeManifestUrl\s*\{[\s\S]*?\n\}/);
  const fnDl = src.match(/function Invoke-ResumableDownload\s*\{[\s\S]*?\n\}/);
  assert.ok(fnHttps, 'Resolve-SafeHttpsUrl function must exist');
  assert.ok(fnJoin, 'Join-SafeManifestUrl function must exist');
  assert.ok(fnDl, 'Invoke-ResumableDownload function must exist');

  const tmpDir = mkTempDir('amr-aud970-971-');
  try {
    const goodBytes = Buffer.from('VALID_HIGGS_ENGINE_DLL_PAYLOAD_V2');
    const goodSha = sha256Hex(goodBytes);
    const staleOldBytes = Buffer.from('OLD_SHORT_DLL');
    const corruptPartBytes = Buffer.from('CORRUPT_PREFIX_');

    const harness = `
$ErrorActionPreference = 'Stop'
${fnHttps[0]}
${fnJoin[0]}
${fnDl[0]}

# --- AUD-971: URL validation ---
$badUrls = @(
  '',
  'http://huggingface.co/model.gguf',
  'ftp://example.com/a.dll',
  'file:///C:/Windows/win.ini',
  'smb://attacker/share/a.dll',
  'https://example.com/a b.dll'
)
$rejectedUrls = 0
foreach ($u in $badUrls) {
  try {
    $null = Resolve-SafeHttpsUrl -Url $u
    throw "UNEXPECTED_URL_ACCEPT:$u"
  } catch {
    if ($_.Exception.Message -like 'UNEXPECTED_URL_ACCEPT:*') { throw }
    $rejectedUrls++
  }
}

$badRels = @(
  '',
  'http://evil.com/x.dll',
  '//evil.com/x.dll',
  '/absolute.dll',
  '..\\escape.dll',
  'sub/../escape.dll',
  'file:///etc/passwd'
)
$rejectedRels = 0
foreach ($r in $badRels) {
  try {
    $null = Join-SafeManifestUrl -BaseUrl 'https://huggingface.co/org/repo/resolve/main' -RelFile $r
    throw "UNEXPECTED_REL_ACCEPT:$r"
  } catch {
    if ($_.Exception.Message -like 'UNEXPECTED_REL_ACCEPT:*') { throw }
    $rejectedRels++
  }
}
$validJoined = Join-SafeManifestUrl -BaseUrl 'https://huggingface.co/org/repo/resolve/main/' -RelFile 'engine/audiocpp_engine.dll'

# --- Mock curl.exe to inspect exact flags & simulate resume / tamper scenarios ---
$script:curlCalls = @()
$script:curlMode = 'good'
function curl.exe {
  $argsList = @($args)
  $script:curlCalls += ,@($argsList)
  $outIdx = [Array]::IndexOf($argsList, '-o')
  $outPath = $argsList[$outIdx + 1]
  $hasResume = ($argsList -contains '-C')
  if ($script:curlMode -eq 'good') {
    [System.IO.File]::WriteAllBytes($outPath, [System.Text.Encoding]::ASCII.GetBytes('VALID_HIGGS_ENGINE_DLL_PAYLOAD_V2'))
  } elseif ($script:curlMode -eq 'corrupt_resume_then_good') {
    if ($hasResume) {
      # Simulate Range stitch onto corrupt .part prefix -> exits 0 with corrupted file!
      $prev = if (Test-Path $outPath) { [System.IO.File]::ReadAllText($outPath) } else { '' }
      [System.IO.File]::WriteAllText($outPath, $prev + 'STITCHED_TAIL')
    } else {
      [System.IO.File]::WriteAllBytes($outPath, [System.Text.Encoding]::ASCII.GetBytes('VALID_HIGGS_ENGINE_DLL_PAYLOAD_V2'))
    }
  } elseif ($script:curlMode -eq 'tampered') {
    [System.IO.File]::WriteAllBytes($outPath, [System.Text.Encoding]::ASCII.GetBytes('TAMPERED_MALICIOUS_DLL'))
  }
  $global:LASTEXITCODE = 0
}

$work = ${psSingleQuote(tmpDir)}

# Case 1 (AUD-970): Stale smaller DLL exists at live OutFile -> must NOT use -C - on live file; stages to .part and replaces atomically
$f1 = Join-Path $work 'engine1.dll'
[System.IO.File]::WriteAllBytes($f1, [System.Text.Encoding]::ASCII.GetBytes('OLD_SHORT_DLL'))
$script:curlCalls = @()
$script:curlMode = 'good'
Invoke-ResumableDownload -Url 'https://huggingface.co/org/repo/resolve/main/engine1.dll' -OutFile $f1 -ExpectedSha256 '${goodSha}'
# Verify via PowerShell AST that EVERY curl.exe invocation in Invoke-ResumableDownload passes
# --proto =https --proto-redir =https and -- option terminator before the URL
$astTokens = $null
$astErrors = $null
$scriptTextUtf8 = [System.IO.File]::ReadAllText(${psSingleQuote(HIGGS_INSTALL_PS1)}, [System.Text.Encoding]::UTF8)
$scriptAst = [System.Management.Automation.Language.Parser]::ParseInput($scriptTextUtf8, [ref]$astTokens, [ref]$astErrors)
$curlAsts = @($scriptAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'curl.exe' }, $true))
$allCurlHaveProtoAndDashDash = ($curlAsts.Count -ge 2)
foreach ($ca in $curlAsts) {
  $elems = @($ca.CommandElements | ForEach-Object { $_.Extent.Text })
  $joinedElems = $elems -join ' '
  if (($joinedElems -notlike '*--proto =https --proto-redir =https*') -or (-not ($elems -contains '--'))) {
    $allCurlHaveProtoAndDashDash = $false
  }
}

$c1UsedResume = ($script:curlCalls[0] -contains '-C')
$c1OutWasPart = ($script:curlCalls[0][[Array]::IndexOf($script:curlCalls[0], '-o') + 1] -eq "$f1.part")
$c1HasProto = (($script:curlCalls[0] -join ' ') -like '*--proto =https --proto-redir =https*')
$c1HasOptEnd = $allCurlHaveProtoAndDashDash
$c1FinalContent = [System.IO.File]::ReadAllText($f1)
$c1PartExists = Test-Path "$f1.part"

# Case 2 (AUD-970): Corrupt .part file exists -> resumed -C - exits 0 with bad SHA-256 -> deletes .part and retries once cleanly without -C -
$f2 = Join-Path $work 'engine2.dll'
[System.IO.File]::WriteAllBytes("$f2.part", [System.Text.Encoding]::ASCII.GetBytes('CORRUPT_PREFIX_'))
$script:curlCalls = @()
$script:curlMode = 'corrupt_resume_then_good'
Invoke-ResumableDownload -Url 'https://huggingface.co/org/repo/resolve/main/engine2.dll' -OutFile $f2 -ExpectedSha256 '${goodSha}'
$c2CallCount = $script:curlCalls.Count
$c2FirstResume = ($script:curlCalls[0] -contains '-C')
$c2SecondResume = ($script:curlCalls[1] -contains '-C')
$c2FinalContent = [System.IO.File]::ReadAllText($f2)
$c2PartExists = Test-Path "$f2.part"

# Case 3 (AUD-970): Tampered download fails SHA-256 -> throws, deletes .part, and leaves live OutFile untouched / absent
$f3 = Join-Path $work 'engine3.dll'
[System.IO.File]::WriteAllBytes($f3, [System.Text.Encoding]::ASCII.GetBytes('OLD_SHORT_DLL'))
$f4 = Join-Path $work 'engine4_new.dll'
$script:curlCalls = @()
$script:curlMode = 'tampered'
$c3Threw = $false
try {
  Invoke-ResumableDownload -Url 'https://huggingface.co/org/repo/resolve/main/engine3.dll' -OutFile $f3 -ExpectedSha256 '${goodSha}'
} catch {
  $c3Threw = $true
}
$c3LivePreserved = ([System.IO.File]::ReadAllText($f3) -eq 'OLD_SHORT_DLL')
$c3PartExists = Test-Path "$f3.part"

$c4Threw = $false
try {
  Invoke-ResumableDownload -Url 'https://huggingface.co/org/repo/resolve/main/engine4.dll' -OutFile $f4 -ExpectedSha256 '${goodSha}'
} catch {
  $c4Threw = $true
}
$c4LiveExists = Test-Path $f4
$c4PartExists = Test-Path "$f4.part"

# Case 4 (AUD-971): Non-HTTPS URL rejected before curl.exe is ever invoked
$script:curlCalls = @()
$c5Threw = $false
try {
  Invoke-ResumableDownload -Url 'http://huggingface.co/org/repo/resolve/main/engine5.dll' -OutFile (Join-Path $work 'engine5.dll') -ExpectedSha256 '${goodSha}'
} catch {
  $c5Threw = $true
}
$c5CurlCount = $script:curlCalls.Count

[PSCustomObject]@{
  rejectedUrls = $rejectedUrls
  expectedBadUrls = $badUrls.Count
  rejectedRels = $rejectedRels
  expectedBadRels = $badRels.Count
  validJoined = $validJoined
  c1UsedResume = $c1UsedResume
  c1OutWasPart = $c1OutWasPart
  c1HasProto = $c1HasProto
  c1HasOptEnd = $c1HasOptEnd
  c1FinalContent = $c1FinalContent
  c1PartExists = $c1PartExists
  c2CallCount = $c2CallCount
  c2FirstResume = $c2FirstResume
  c2SecondResume = $c2SecondResume
  c2FinalContent = $c2FinalContent
  c2PartExists = $c2PartExists
  c3Threw = $c3Threw
  c3LivePreserved = $c3LivePreserved
  c3PartExists = $c3PartExists
  c4Threw = $c4Threw
  c4LiveExists = $c4LiveExists
  c4PartExists = $c4PartExists
  c5Threw = $c5Threw
  c5CurlCount = $c5CurlCount
} | ConvertTo-Json -Compress
`;
    const { stdout } = await runPowerShellEncoded(harness);
    const jsonLine = stdout.trim().split(/\r?\n/).pop();
    const res = JSON.parse(jsonLine);

    assert.equal(res.rejectedUrls, res.expectedBadUrls);
    assert.equal(res.rejectedRels, res.expectedBadRels);
    assert.equal(res.validJoined, 'https://huggingface.co/org/repo/resolve/main/engine/audiocpp_engine.dll');

    assert.equal(res.c1UsedResume, false, 'Stale OutFile without .part must not trigger -C -');
    assert.equal(res.c1OutWasPart, true, 'Download must target .part staging file');
    assert.equal(res.c1HasProto, true, 'curl.exe must enforce --proto =https --proto-redir =https');
    assert.equal(res.c1HasOptEnd, true, 'curl.exe must include -- option terminator');
    assert.equal(res.c1FinalContent, goodBytes.toString('ascii'));
    assert.equal(res.c1PartExists, false);

    assert.equal(res.c2CallCount, 2, 'Corrupt resumed download must retry once cleanly');
    assert.equal(res.c2FirstResume, true);
    assert.equal(res.c2SecondResume, false);
    assert.equal(res.c2FinalContent, goodBytes.toString('ascii'));
    assert.equal(res.c2PartExists, false);

    assert.equal(res.c3Threw, true);
    assert.equal(res.c3LivePreserved, true, 'Tampered download must not overwrite existing live DLL');
    assert.equal(res.c3PartExists, false, 'Tampered .part staging file must be deleted');

    assert.equal(res.c4Threw, true);
    assert.equal(res.c4LiveExists, false, 'Tampered download must not leave unverified DLL on disk');
    assert.equal(res.c4PartExists, false);

    assert.equal(res.c5Threw, true);
    assert.equal(res.c5CurlCount, 0, 'Non-HTTPS URL must be rejected before invoking curl.exe');
  } finally {
    rmTempDir(tmpDir);
  }
});

// ============================================================================
// AUD-972: -StopServer verifies process identity & startup crash cleans PID file
// ============================================================================

test('AUD-972: -StopServer refuses to kill unrelated PIDs, stops genuine higgs-studio-server.py PIDs, and startup crash removes leaked PID file', { skip: process.platform !== 'win32' }, async () => {
  const tmpDir = mkTempDir('amr-aud972-');
  const pidFile = path.join(tmpDir, 'higgs-server.pid');

  // Spawn an unrelated Node child process to simulate a recycled PID
  const unrelatedChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  let higgsChild = null;

  try {
    assert.ok(unrelatedChild.pid > 0, 'Unrelated child process must have valid PID');

    // Case 1: PID file points to unrelated live process -> must NOT kill it, must remove PID file
    fs.writeFileSync(pidFile, `${unrelatedChild.pid}\n`, 'ascii');
    const res1 = await execFileAsync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HIGGS_INSTALL_PS1, '-InstallDir', tmpDir, '-StopServer'],
      { windowsHide: true, timeout: 15000, encoding: 'utf8' },
    );
    assert.equal(fs.existsSync(pidFile), false, 'Stale PID file must be removed');
    assert.equal(unrelatedChild.exitCode, null, 'Unrelated process must NOT be killed by -StopServer');
    assert.doesNotThrow(() => process.kill(unrelatedChild.pid, 0), 'Unrelated PID must remain alive');
    assert.match(res1.stdout, /Пропущен PID=/);

    // Case 2: PID file points to a dead / non-existent PID -> exits 0, removes PID file, does NOT claim stopped
    fs.writeFileSync(pidFile, '999999\n', 'ascii');
    const res2 = await execFileAsync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HIGGS_INSTALL_PS1, '-InstallDir', tmpDir, '-StopServer'],
      { windowsHide: true, timeout: 15000, encoding: 'utf8' },
    );
    assert.equal(fs.existsSync(pidFile), false, 'Dead PID file must be removed');
    assert.doesNotMatch(res2.stdout, /Остановлен процесс/);

    // Case 3: PID file points to a genuine higgs-studio-server.py process -> MUST stop it and delete PID file
    if (PYTHON_EXE) {
      const dummyServerPy = path.join(tmpDir, 'higgs-studio-server.py');
      fs.writeFileSync(dummyServerPy, 'import time\ntime.sleep(30)\n', 'utf8');
      higgsChild = spawn(PYTHON_EXE, [dummyServerPy], { windowsHide: true, stdio: 'ignore' });
      assert.ok(higgsChild.pid > 0);

      fs.writeFileSync(pidFile, `${higgsChild.pid}\n`, 'ascii');
      const res3 = await execFileAsync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', HIGGS_INSTALL_PS1, '-InstallDir', tmpDir, '-StopServer'],
        { windowsHide: true, timeout: 15000, encoding: 'utf8' },
      );
      assert.equal(fs.existsSync(pidFile), false, 'PID file must be removed after stopping Higgs server');
      assert.match(res3.stdout, /Остановлен процесс сервера Higgs PID=/);

      // Wait briefly for OS process table to reflect termination
      await new Promise((resolve) => {
        if (higgsChild.exitCode !== null || higgsChild.signalCode !== null) return resolve();
        higgsChild.once('exit', resolve);
        setTimeout(resolve, 3000);
      });
      let stillAlive = false;
      try {
        process.kill(higgsChild.pid, 0);
        stillAlive = true;
      } catch {}
      assert.equal(stillAlive, false, 'Genuine higgs-studio-server.py process must be terminated');
    }

    // Case 4: Startup crash in -StartServer (`if ($proc.HasExited)`) must remove $PidFile before throwing
    const crashInstallDir = path.join(tmpDir, 'crash-studio');
    const venvScriptsDir = path.join(crashInstallDir, '.venv', 'Scripts');
    fs.mkdirSync(venvScriptsDir, { recursive: true });
    fs.writeFileSync(path.join(crashInstallDir, 'HiggsAudioV3Studio.exe'), 'stub', 'utf8');

    // Reserve a closed port so Test-HiggsStudioApi returns false
    const probeSrv = http.createServer((_req, res) => { res.writeHead(500); res.end(); });
    await new Promise((resolve) => probeSrv.listen(0, '127.0.0.1', resolve));
    const { port: unusedPort } = probeSrv.address();
    await new Promise((resolve) => probeSrv.close(resolve));

    const crashPidFile = path.join(crashInstallDir, 'higgs-server.pid');
    if (PYTHON_EXE) {
      // Build lightweight venv without pip so `& $VenvPy -c "import fastapi, uvicorn, pydantic"` succeeds without uv
      rmTempDir(path.join(crashInstallDir, '.venv'));
      execFileSync(PYTHON_EXE, ['-m', 'venv', '--without-pip', path.join(crashInstallDir, '.venv')], {
        windowsHide: true,
        timeout: 20000,
      });
      const pyStubsDir = path.join(tmpDir, 'py-stubs');
      fs.mkdirSync(pyStubsDir, { recursive: true });
      for (const m of ['fastapi.py', 'uvicorn.py', 'pydantic.py']) {
        fs.writeFileSync(path.join(pyStubsDir, m), '# stub\n', 'utf8');
      }
      const runCrashScript = `
$ErrorActionPreference = 'Stop'
$env:PYTHONPATH = ${psSingleQuote(pyStubsDir)}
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
  # Launch a real short-lived process that exits immediately with code 42
  return Microsoft.PowerShell.Management\\Start-Process -FilePath ${psSingleQuote(PYTHON_EXE)} -ArgumentList @('-c', 'import sys; sys.stderr.write("startup boom\\n"); sys.exit(42)') -RedirectStandardOutput $RedirectStandardOutput -RedirectStandardError $RedirectStandardError -WindowStyle Hidden -PassThru
}
& ${psSingleQuote(HIGGS_INSTALL_PS1)} -InstallDir ${psSingleQuote(crashInstallDir)} -Port ${unusedPort} -StartServer
`;
      let crashedAsExpected = false;
      try {
        await runPowerShellEncoded(runCrashScript, 20000);
      } catch (err) {
        crashedAsExpected = true;
        assert.match(String(err.stderr || err.message), /Сервер завершился при старте|startup boom/i);
      }
      assert.equal(crashedAsExpected, true, '-StartServer must throw when server crashes at startup');
      assert.equal(fs.existsSync(crashPidFile), false, 'AUD-972: Startup crash must delete leaked higgs-server.pid');
    }
  } finally {
    try { unrelatedChild.kill(); } catch {}
    try { if (higgsChild) higgsChild.kill(); } catch {}
    rmTempDir(tmpDir);
  }
});
