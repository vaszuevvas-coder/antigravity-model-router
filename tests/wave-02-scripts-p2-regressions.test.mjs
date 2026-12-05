import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  alignMonologueWordsToSegments,
  detectPcmWavSpeechBoundsMs,
  ensureDesignedChannelVoice,
  generateLyriaSoundtrack,
  synthesizeGemini38Segment,
  synthesizeSingleTakeRussianMonologue,
  synthesizeStudioRussianVoiceover,
} from '../scripts/lib/gemini-media-engine.mjs';
import {
  buildInstallerCSharpSource,
  buildReleasePackages,
  parsePackCliArgs,
} from '../scripts/pack-release.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'amr-w02p2-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return process.platform === 'win32' && typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(raw) : raw;
}

function makePcm16WavBuffer({ sampleRate = 24000, durationMs = 500, activeStartMs = 0, activeEndMs = durationMs } = {}) {
  const totalFrames = Math.max(1, Math.round((sampleRate * durationMs) / 1000));
  const dataBytes = totalFrames * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  const startFrame = Math.max(0, Math.round((sampleRate * activeStartMs) / 1000));
  const endFrame = Math.min(totalFrames, Math.round((sampleRate * activeEndMs) / 1000));
  for (let f = startFrame; f < endFrame; f++) {
    const sample = Math.round(Math.sin((f / sampleRate) * 2 * Math.PI * 440) * 12000);
    buf.writeInt16LE(sample, 44 + f * 2);
  }
  return buf;
}

function readZipEntryText(zipBuffer, wantedSuffix) {
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= Math.max(0, zipBuffer.length - 65558); i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP EOCD signature not found');
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (pos < cdEnd) {
    assert.equal(zipBuffer.readUInt32LE(pos), 0x02014b50);
    const method = zipBuffer.readUInt16LE(pos + 10);
    const compSize = zipBuffer.readUInt32LE(pos + 20);
    const nameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLen = zipBuffer.readUInt16LE(pos + 32);
    const localOffset = zipBuffer.readUInt32LE(pos + 42);
    const name = zipBuffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (name.endsWith(wantedSuffix)) {
      const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
      const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const compData = zipBuffer.subarray(dataStart, dataStart + compSize);
      const raw = method === 8 ? zlib.inflateRawSync(compData) : compData;
      return raw.toString('utf8');
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

function findCscExeOnWin() {
  if (process.platform !== 'win32') return '';
  const winDir = process.env.WINDIR || 'C:\\Windows';
  return [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].find((p) => fs.existsSync(p)) || '';
}

// ============================================================================
// AUD-567: detectPcmWavSpeechBoundsMs clamps speechEndMs to durationMs
// ============================================================================

test('AUD-567: detectPcmWavSpeechBoundsMs never returns speechEndMs greater than durationMs', () => {
  const shortWav = makePcm16WavBuffer({ durationMs: 60, activeStartMs: 0, activeEndMs: 60 });
  const shortBounds = detectPcmWavSpeechBoundsMs(shortWav);
  assert.equal(shortBounds.durationMs, 60);
  assert.ok(shortBounds.speechEndMs <= shortBounds.durationMs, `speechEndMs (${shortBounds.speechEndMs}) exceeded durationMs (${shortBounds.durationMs})`);
  assert.ok(shortBounds.speechStartMs <= shortBounds.speechEndMs);

  const lateWav = makePcm16WavBuffer({ durationMs: 1000, activeStartMs: 940, activeEndMs: 990 });
  const lateBounds = detectPcmWavSpeechBoundsMs(lateWav);
  assert.equal(lateBounds.durationMs, 1000);
  assert.ok(lateBounds.speechStartMs >= 930 && lateBounds.speechStartMs <= 950, `unexpected speechStartMs=${lateBounds.speechStartMs}`);
  assert.equal(lateBounds.speechEndMs, 1000, `expected speechEndMs clamped to 1000, got ${lateBounds.speechEndMs}`);
});

// ============================================================================
// AUD-566: ensureDesignedChannelVoice drains/cancels check.body on both branches
// ============================================================================

test('AUD-566: ensureDesignedChannelVoice cancels fetch response body during voice cache validation', async () => {
  const tmpDir = makeTempDir('amr-aud566-');
  try {
    const prompt = 'Warm Russian developer voice';
    const cachedProfile = {
      engine: 'gemini-voice-design',
      gender: 'male',
      requestedLanguageCode: 'ru-RU',
      languageCode: 'ru-RU',
      prompt,
      voiceId: 'voice_cached_ok_01',
    };
    fs.writeFileSync(path.join(tmpDir, 'voice-profile.json'), JSON.stringify(cachedProfile), 'utf8');

    let okCancelCount = 0;
    const okRes = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'MOCK_KEY',
      prompt,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        body: {
          cancel: async () => { okCancelCount++; },
        },
      }),
    });
    assert.equal(okRes.cached, true);
    assert.equal(okRes.voiceId, 'voice_cached_ok_01');
    assert.equal(okCancelCount, 1, 'Expected check.body.cancel() on ok branch');

    let missCancelCount = 0;
    const missRes = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'MOCK_KEY',
      prompt,
      fetchImpl: async (_url, init = {}) => {
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'voice_recreated_02', display_name: 'Recreated' }), { status: 200 });
        }
        return {
          ok: false,
          status: 404,
          body: {
            cancel: async () => { missCancelCount++; },
          },
        };
      },
    });
    assert.equal(missRes.cached, false);
    assert.equal(missRes.voiceId, 'voice_recreated_02');
    assert.equal(missCancelCount, 1, 'Expected check.body.cancel() on non-ok branch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-569: reject 0-byte decoded audio and write files atomically
// ============================================================================

test('AUD-569: generateLyriaSoundtrack and synthesizeGemini38Segment reject 0-byte decoded audio and write atomically', async () => {
  const tmpDir = makeTempDir('amr-aud569-');
  try {
    const emptyAudioResponse = () => new Response(JSON.stringify({
      output_audio: { data: '   !!!   ', mime_type: 'audio/mp3' },
    }), { status: 200 });

    const badMp3 = path.join(tmpDir, 'bad-lyria.mp3');
    await assert.rejects(
      generateLyriaSoundtrack({
        outMp3Path: badMp3,
        prompt: 'Ambient synth',
        apiKey: 'MOCK_KEY',
        fetchImpl: async () => emptyAudioResponse(),
      }),
      /Lyria soundtrack returned no audio/i
    );
    assert.equal(fs.existsSync(badMp3), false, 'Must not write 0-byte MP3 on invalid base64');

    const fbRes = await generateLyriaSoundtrack({
      outMp3Path: badMp3,
      prompt: 'Ambient synth',
      apiKey: 'MOCK_KEY',
      allowProceduralFallback: true,
      fetchImpl: async () => emptyAudioResponse(),
    });
    assert.equal(fbRes.ok, false);
    assert.equal(fbRes.fallbackRequired, true);
    assert.equal(fbRes.reason, 'lyria_no_audio');
    assert.equal(fs.existsSync(badMp3), false);

    const goodMp3 = path.join(tmpDir, 'good-lyria.mp3');
    const mp3Payload = Buffer.from('ID3-mock-mp3-payload-bytes');
    const okLyria = await generateLyriaSoundtrack({
      outMp3Path: goodMp3,
      prompt: 'Ambient synth',
      apiKey: 'MOCK_KEY',
      fetchImpl: async () => new Response(JSON.stringify({
        output_audio: { data: mp3Payload.toString('base64'), mime_type: 'audio/mp3' },
      }), { status: 200 }),
    });
    assert.equal(okLyria.ok, true);
    assert.equal(okLyria.bytes, mp3Payload.length);
    assert.deepEqual(fs.readFileSync(goodMp3), mp3Payload);
    assert.equal(fs.readdirSync(tmpDir).some((n) => n.includes('.tmp-')), false);

    const badWav = path.join(tmpDir, 'bad-tts.wav');
    await assert.rejects(
      synthesizeGemini38Segment({
        text: 'Привет мир',
        outWavPath: badWav,
        apiKey: 'MOCK_KEY',
        fetchImpl: async () => new Response(JSON.stringify({
          output_audio: { data: '   ', mime_type: 'audio/wav' },
        }), { status: 200 }),
      }),
      /empty decoded audio/i
    );
    assert.equal(fs.existsSync(badWav), false, 'Must not write 0-byte WAV on empty decoded audio');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-565: synthesizeStudioRussianVoiceover validates Windows-illegal segment IDs upfront
// ============================================================================

test('AUD-565: synthesizeStudioRussianVoiceover rejects Windows-illegal segment IDs before any API call', async () => {
  const tmpDir = makeTempDir('amr-aud565-');
  try {
    const illegalIds = ['seg?1', 'seg*2', 'seg<3>', 'seg|4', 'seg"5', 'seg:6', '../escape'];
    for (const badId of illegalIds) {
      let fetchCalls = 0;
      await assert.rejects(
        synthesizeStudioRussianVoiceover(
          [
            { id: 'seg_ok', text: 'Первый сегмент' },
            { id: badId, text: 'Плохой сегмент' },
          ],
          path.join(tmpDir, 'out'),
          {
            provider: 'gemini',
            apiKey: 'MOCK_KEY',
            fetchImpl: async () => {
              fetchCalls++;
              return new Response(JSON.stringify({ id: 'voice_should_not_be_called' }), { status: 200 });
            },
          }
        ),
        /Invalid voiceover segment id|Segment path escapes outDir/i
      );
      assert.equal(fetchCalls, 0, `Expected 0 network calls for illegal segment id "${badId}", got ${fetchCalls}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-564: alignMonologueWordsToSegments keeps final segment monotonic
// ============================================================================

test('AUD-564: alignMonologueWordsToSegments prevents final segment speechStartMs from preceding previous speechEndMs', () => {
  const aligned = alignMonologueWordsToSegments(
    [
      { text: 'раз', offsetMs: 100, durationMs: 50 },
      { text: 'два', offsetMs: 160, durationMs: 200 },
    ],
    ['раз', 'два'],
    { speechStartMs: 100, speechEndMs: 400 }
  );
  assert.equal(aligned.length, 2);
  assert.equal(aligned[0].speechStartMs, 100);
  assert.equal(aligned[0].speechEndMs, 190);
  assert.ok(
    aligned[1].speechStartMs >= aligned[0].speechEndMs,
    `Final segment overlapped previous segment: seg1.start=${aligned[1].speechStartMs} < seg0.end=${aligned[0].speechEndMs}`
  );
  assert.equal(aligned[1].speechStartMs, 190);
  assert.ok(aligned[1].speechEndMs >= aligned[1].speechStartMs);

  const single = alignMonologueWordsToSegments(
    [{ text: 'один', offsetMs: 140, durationMs: 200 }],
    ['один'],
    { speechStartMs: 100, speechEndMs: 400 }
  );
  assert.equal(single.length, 1);
  assert.equal(single[0].speechStartMs, 100);
  assert.equal(single[0].speechEndMs, 400);
});

// ============================================================================
// AUD-568: synthesizeSingleTakeRussianMonologue short-circuits on empty segments
// ============================================================================

test('AUD-568: synthesizeSingleTakeRussianMonologue returns [] immediately on empty segments without network calls', async () => {
  const tmpDir = makeTempDir('amr-aud568-');
  try {
    let fetchCalls = 0;
    const spyFetch = async () => {
      fetchCalls++;
      throw new Error('Network must not be called for empty segments');
    };

    const geminiOutDir = path.join(tmpDir, 'gemini-empty');
    const resGemini = await synthesizeSingleTakeRussianMonologue([], geminiOutDir, {
      provider: 'gemini',
      apiKey: 'MOCK_KEY',
      fetchImpl: spyFetch,
    });
    assert.deepEqual(resGemini, []);
    assert.equal(fetchCalls, 0);
    assert.equal(fs.existsSync(geminiOutDir), false, 'Should not create outDir on empty segments');

    const resHiggs = await synthesizeSingleTakeRussianMonologue([{ text: 'missing id' }], path.join(tmpDir, 'higgs-empty'), {
      provider: 'higgs',
      fetchImpl: spyFetch,
    });
    assert.deepEqual(resHiggs, []);
    assert.equal(fetchCalls, 0);

    const resEdge = await synthesizeSingleTakeRussianMonologue([], path.join(tmpDir, 'edge-empty'), {
      provider: 'edge',
      fetchImpl: spyFetch,
    });
    assert.deepEqual(resEdge, []);
    assert.equal(fetchCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-558: Generated uninstall.bat & Удалить плагин.bat check Node >= 22 and preserve '!' paths
// ============================================================================

test('AUD-558: packaged uninstall scripts validate Node >= 22 and preserve exclamation marks in paths and args', () => {
  const tmpRoot = makeTempDir('amr-aud558-');
  try {
    const distDir = path.join(tmpRoot, 'dist');
    const pkg = buildReleasePackages({ repoRoot: REPO_ROOT, outDir: distDir, zipOnly: true, silent: true });
    const zipBuf = fs.readFileSync(pkg.zipPath);

    const ruBat = readZipEntryText(zipBuf, '/Удалить плагин.bat');
    const enBat = readZipEntryText(zipBuf, '/uninstall.bat');
    assert.ok(ruBat, 'Expected Удалить плагин.bat inside release ZIP');
    assert.ok(enBat, 'Expected uninstall.bat inside release ZIP');

    for (const [label, content] of [['Удалить плагин.bat', ruBat], ['uninstall.bat', enBat]]) {
      const beforeFindNode = content.split(':FIND_NODE')[0];
      assert.doesNotMatch(beforeFindNode, /setlocal\s+EnableDelayedExpansion/i, `${label} must not enable global delayed expansion`);
      assert.match(content, /"%NODE_EXE%" "%SCRIPT_DIR%install\.js" --uninstall/);
      assert.match(content, /if !_NODE_MAJOR! GEQ 22/);
      assert.match(content, /if defined VOLTA_HOME call :CHECK_NODE_DIR/);
    }

    if (process.platform === 'win32') {
      const bangDir = path.join(tmpRoot, 'dir!with!bang');
      fs.mkdirSync(bangDir, { recursive: true });
      const markerPath = path.join(bangDir, 'uninstall-marker.json');
      fs.writeFileSync(
        path.join(bangDir, 'install.js'),
        [
          'import fs from "node:fs";',
          `fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({ execPath: process.execPath, argv: process.argv.slice(2) }), "utf8");`,
        ].join('\n'),
        'utf8'
      );
      const enBatPath = path.join(bangDir, 'uninstall.bat');
      fs.writeFileSync(enBatPath, enBat, 'utf8');

      const goodNodeDir = path.join(tmpRoot, 'node!22!bin');
      fs.mkdirSync(goodNodeDir, { recursive: true });
      const goodNodeExe = path.join(goodNodeDir, 'node.exe');
      fs.copyFileSync(process.execPath, goodNodeExe);

      const pathParts = [];
      const cscPath = findCscExeOnWin();
      if (cscPath) {
        const oldNodeDir = path.join(tmpRoot, 'node18-bin');
        fs.mkdirSync(oldNodeDir, { recursive: true });
        const fakeCs = path.join(oldNodeDir, 'FakeNode18.cs');
        fs.writeFileSync(fakeCs, 'using System; class P { static void Main() { Console.WriteLine("v18.20.4"); } }', 'utf8');
        execFileSync(cscPath, ['/nologo', `/out:${path.join(oldNodeDir, 'node.exe')}`, fakeCs], {
          encoding: 'utf8',
          timeout: 30000,
          windowsHide: true,
        });
        pathParts.push(oldNodeDir);
      }
      pathParts.push(goodNodeDir, path.join(process.env.WINDIR || 'C:\\Windows', 'System32'));

      const targetWithBang = path.join(tmpRoot, 'target!folder!name', 'antigravity-model-router');
      const runEnv = {
        ...process.env,
        PATH: pathParts.join(';'),
        ProgramFiles: path.join(tmpRoot, 'empty-pf'),
        'ProgramFiles(x86)': path.join(tmpRoot, 'empty-pf86'),
        LOCALAPPDATA: path.join(tmpRoot, 'empty-local'),
        USERPROFILE: path.join(tmpRoot, 'empty-profile'),
        NVM_SYMLINK: '',
        VOLTA_HOME: '',
      };

      const res = spawnSync(
        'cmd.exe',
        ['/d', '/c', enBatPath, '--silent', '--target', targetWithBang],
        {
          cwd: bangDir,
          encoding: 'utf8',
          env: runEnv,
          windowsHide: true,
          timeout: 20000,
        }
      );
      assert.equal(res.status, 0, `uninstall.bat failed (status=${res.status}): stdout=${res.stdout} stderr=${res.stderr}`);
      assert.equal(fs.existsSync(markerPath), true, 'Expected stub install.js to be invoked');
      const info = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      assert.equal(path.resolve(info.execPath).toLowerCase(), path.resolve(goodNodeExe).toLowerCase(), 'Must skip Node v18 and pick Node v22+ from path containing !');
      assert.ok(info.argv.includes('--uninstall'), `Expected --uninstall in argv: ${JSON.stringify(info.argv)}`);
      assert.ok(info.argv.includes(targetWithBang), `Expected target path with '!' preserved in argv, got: ${JSON.stringify(info.argv)}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-555, AUD-556, AUD-554: C# Setup.exe FindWingetExecutable, ExtractPayloadToTemp cleanup, OpenTargetFolder quoting
// ============================================================================

test('AUD-555, AUD-556, AUD-554: C# installer resolves winget full path, cleans temp dir on extract failure, and quotes OpenTargetFolder', () => {
  const cs = buildInstallerCSharpSource('4.12.8');

  assert.match(cs, /internal static string FindWingetExecutable\(\)/);
  assert.match(cs, /internal static bool HasWinget\(\)\s*\{\s*return !string\.IsNullOrEmpty\(FindWingetExecutable\(\)\);\s*\}/);
  assert.doesNotMatch(cs, /RunExternalProcess\(\s*"winget"/, 'Must pass resolved wingetExe instead of bare "winget"');

  assert.match(cs, /ExtractPayloadToTemp\(Action<string> log\)[\s\S]*?Directory\.CreateDirectory\(tempDir\);[\s\S]*?try\s*\{[\s\S]*?\}\s*catch\s*\{\s*TryDeleteDirectory\(tempDir\);\s*throw;\s*\}/);

  assert.match(cs, /private void OpenTargetFolder\(\)[\s\S]*?using \(Process proc = Process\.Start\("explorer\.exe", Program\.QuoteArg\(openPath\)\)\)[\s\S]*?catch \(Exception ex\)[\s\S]*?MessageBox\.Show/);

  const cscPath = findCscExeOnWin();
  if (cscPath) {
    const tmpRoot = makeTempDir('amr-w02-cs-');
    try {
      const csFile = path.join(tmpRoot, 'Installer.cs');
      const driverFile = path.join(tmpRoot, 'Driver.cs');
      const testExe = path.join(tmpRoot, 'Wave02SetupTest.exe');
      fs.writeFileSync(csFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(cs, 'utf8')]));

      const driverCs = `using System;
using System.Collections.Generic;
using System.IO;
using AntigravityModelRouterSetup;

internal static class Wave02SetupTest
{
    [STAThread]
    private static int Main(string[] args)
    {
        string tmpBase = args[0];

        // AUD-555: FindWingetExecutable returns full path and HasWinget agrees
        string wgDir = Path.Combine(tmpBase, "custom winget dir");
        Directory.CreateDirectory(wgDir);
        string fakeWinget = Path.Combine(wgDir, "winget.exe");
        File.WriteAllText(fakeWinget, "stub");
        Environment.SetEnvironmentVariable("PATH", "\\"" + wgDir + "\\"");
        string resolvedWg = Program.FindWingetExecutable();
        if (string.IsNullOrEmpty(resolvedWg) || !File.Exists(resolvedWg) || !Path.IsPathRooted(resolvedWg))
        {
            throw new Exception("FindWingetExecutable failed to return rooted existing path: " + resolvedWg);
        }
        if (!Program.HasWinget())
        {
            throw new Exception("HasWinget returned false when FindWingetExecutable succeeded");
        }

        // AUD-556: ExtractPayloadToTemp cleans up tempDir when embedded resource is missing
        string sysTemp = Path.GetTempPath();
        HashSet<string> beforeDirs = new HashSet<string>(Directory.GetDirectories(sysTemp, "ag-router-setup-*"), StringComparer.OrdinalIgnoreCase);
        bool threw = false;
        try
        {
            Program.ExtractPayloadToTemp(null);
        }
        catch (InvalidOperationException)
        {
            threw = true;
        }
        if (!threw)
        {
            throw new Exception("ExtractPayloadToTemp did not throw when embedded resource is missing");
        }
        string[] afterDirs = Directory.GetDirectories(sysTemp, "ag-router-setup-*");
        foreach (string d in afterDirs)
        {
            if (!beforeDirs.Contains(d))
            {
                throw new Exception("ExtractPayloadToTemp leaked temporary directory: " + d);
            }
        }

        Console.WriteLine("WAVE02_CS_OK");
        return 0;
    }
}
`;
      fs.writeFileSync(driverFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(driverCs, 'utf8')]));

      execFileSync(
        cscPath,
        [
          '/nologo',
          `/out:${testExe}`,
          '/main:Wave02SetupTest',
          '/r:System.dll',
          '/r:System.Core.dll',
          '/r:System.Drawing.dll',
          '/r:System.Windows.Forms.dll',
          '/r:System.IO.Compression.dll',
          '/r:System.IO.Compression.FileSystem.dll',
          csFile,
          driverFile,
        ],
        { encoding: 'utf8', timeout: 30000, windowsHide: true }
      );

      const out = execFileSync(testExe, [tmpRoot], {
        encoding: 'utf8',
        timeout: 20000,
        windowsHide: true,
      });
      assert.match(out, /WAVE02_CS_OK/);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// AUD-557: Non-Windows buildReleasePackages removes stale Setup.exe when zipOnly is false
// ============================================================================

test('AUD-557: non-Windows buildReleasePackages removes stale Setup.exe in outDir when zipOnly is false', () => {
  const tmpRoot = makeTempDir('amr-aud557-');
  try {
    const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
    const version = pluginJson.version;
    const outDir = path.join(tmpRoot, 'dist');
    fs.mkdirSync(outDir, { recursive: true });
    const staleExePath = path.join(outDir, `The-Tunnel-v${version}-Setup.exe`);
    fs.writeFileSync(staleExePath, 'STALE_EXE_BYTES', 'utf8');

    const packUrl = new URL('../scripts/pack-release.mjs', import.meta.url).href;
    const script = [
      'Object.defineProperty(process, "platform", { value: "linux", configurable: true });',
      `const { buildReleasePackages } = await import(${JSON.stringify(packUrl)});`,
      `const res = buildReleasePackages({ repoRoot: ${JSON.stringify(REPO_ROOT)}, outDir: ${JSON.stringify(outDir)}, zipOnly: false, silent: true });`,
      'console.log(JSON.stringify({ ok: res.ok, exePath: res.exePath, artifacts: res.artifacts.map((a) => a.fileName) }));',
    ].join('\n');

    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    assert.equal(run.status, 0, `Child build failed: stderr=${run.stderr} stdout=${run.stdout}`);
    const parsed = JSON.parse(run.stdout.trim().split(/\r?\n/).pop());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.exePath, '');
    assert.deepEqual(parsed.artifacts, [`The-Tunnel-v${version}.zip`]);
    assert.equal(fs.existsSync(staleExePath), false, 'Stale Setup.exe must be deleted on non-Windows when zipOnly is false');

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'release-manifest.json'), 'utf8'));
    assert.equal(manifest.artifacts.length, 1);
    assert.equal(manifest.artifacts[0].fileName, `The-Tunnel-v${version}.zip`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// AUD-559: parsePackCliArgs rejects missing or flag-like --out values
// ============================================================================

test('AUD-559: parsePackCliArgs rejects missing or flag-like --out values and CLI exits non-zero', () => {
  assert.throws(() => parsePackCliArgs(['--out', '--zip-only']), /Missing or invalid value for --out/i);
  assert.throws(() => parsePackCliArgs(['--out']), /Missing or invalid value for --out/i);
  assert.throws(() => parsePackCliArgs(['--out=']), /Missing or invalid value for --out=/i);
  assert.throws(() => parsePackCliArgs(['--out=   ']), /Missing or invalid value for --out=/i);
  assert.throws(() => parsePackCliArgs(['--out=--zip-only']), /Missing or invalid value for --out=/i);

  assert.deepEqual(
    parsePackCliArgs(['--out', 'custom-out', '--zip-only', '--silent']),
    { zipOnly: true, outDir: 'custom-out', silent: true }
  );
  assert.deepEqual(
    parsePackCliArgs(['--out=custom-out-2']),
    { zipOnly: false, outDir: 'custom-out-2', silent: false }
  );

  const tmpCwd = makeTempDir('amr-aud559-');
  try {
    const packScript = path.join(REPO_ROOT, 'scripts', 'pack-release.mjs');
    const run = spawnSync(process.execPath, [packScript, '--out', '--zip-only'], {
      cwd: tmpCwd,
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
    assert.notEqual(run.status, 0, 'Expected non-zero exit status for `--out --zip-only`');
    assert.equal(fs.existsSync(path.join(tmpCwd, '--zip-only')), false, 'Must not create literal --zip-only directory');
  } finally {
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});
