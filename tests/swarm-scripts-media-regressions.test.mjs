import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';

import {
  probeAudioDurationSec,
  synthesizeRussianVoiceover,
} from '../scripts/lib/edge-tts-v2.mjs';
import {
  alignMonologueWordsToSegments,
  ensureDesignedChannelVoice,
  extractWordsFromTranscribeResponse,
  synthesizeSingleTakeRussianMonologue,
  synthesizeStudioRussianVoiceover,
} from '../scripts/lib/gemini-media-engine.mjs';
import {
  synthesizeHiggsRussianVoiceover,
  synthesizeHiggsV3Segment,
} from '../scripts/lib/higgs-tts-local.mjs';
import {
  buildShowcaseHtml,
  highlightTsLine,
} from '../scripts/showcase-8m-html.mjs';
import {
  SCENES_SPEC,
  SHOWCASE_META,
} from '../scripts/showcase-8m-data.mjs';

registerSuiteLifecycle(test);

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function makeTempDir(prefix = 'swarm-scripts-media-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePcm16Mono24kWav(durationSec = 0.5, amplitude = 12000) {
  const sampleRate = 24000;
  const numSamples = Math.max(240, Math.round(sampleRate * durationSec));
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

// ============================================================================
// 1. scripts/higgs-studio-server.py (AUD-738)
// ============================================================================

test('AUD-738: higgs-studio-server.py checks handle/loaded inside self.lock in synthesize()', () => {
  const pyPath = path.join(REPO_ROOT, 'scripts', 'higgs-studio-server.py');
  const src = fs.readFileSync(pyPath, 'utf8');
  const synthMatch = /def synthesize\([\s\S]*?def resolve_default_studio_root/.exec(src);
  assert.ok(synthMatch, 'synthesize method should exist');
  const synthBody = synthMatch[0];
  const lockIdx = synthBody.indexOf('with self.lock:');
  const guardIdx = synthBody.indexOf('if not self.lib or not self.handle or not self.loaded:');
  assert.ok(lockIdx > 0, 'with self.lock: should exist in synthesize()');
  assert.ok(guardIdx > lockIdx, 'handle/loaded guard must be inside with self.lock:');
});

// ============================================================================
// 2. scripts/install-higgs-v3-studio.ps1 (AUD-656, AUD-657, AUD-740, AUD-743, AUD-741)
// ============================================================================

test('AUD-656 & AUD-657 & AUD-740 & AUD-743 & AUD-741: install-higgs-v3-studio.ps1 fixes & PowerShell behavior', () => {
  const ps1Path = path.join(REPO_ROOT, 'scripts', 'install-higgs-v3-studio.ps1');
  const src = fs.readFileSync(ps1Path, 'utf8');

  // AUD-656: multi-GPU coercion
  assert.match(src, /\$gpuLines\s*=\s*@/, 'Show-GpuProfile should coerce nvidia-smi output to array of lines');
  assert.match(src, /\$primaryGpu\s*=/, 'Show-GpuProfile should match against a single GPU string');

  // AUD-657: Test-HiggsStudioApi uses Write-Host for JSON so return value is clean [bool]
  assert.match(src, /Write-Host\s+\(\$res\s*\|\s*ConvertTo-Json\s+-Compress\)/);

  // AUD-740: empty PID file guard
  assert.match(src, /if\s*\(\$null\s*-ne\s*\$rawPid\)/);

  // AUD-743: derive ApiUrl from Port and probe custom port in -StartServer
  assert.match(src, /PSBoundParameters\.ContainsKey\('ApiUrl'\)/);
  assert.match(src, /\$startApiUrl\s*=\s*"http:\/\/127\.0\.0\.1:\$Port"/);

  // AUD-741: stop leaked background process and remove PID file on timeout
  assert.match(src, /if\s*\(\$proc\s*-and\s*-not\s*\$proc\.HasExited\)\s*\{\s*Stop-Process\s+-Id\s+\$proc\.Id\s+-Force/s);

  if (process.platform === 'win32') {
    // Live PowerShell test for AUD-740: -StopServer on a 0-byte PID file must exit 0 and delete the file
    const tmpDir = makeTempDir('higgs-ps1-');
    try {
      const pidFile = path.join(tmpDir, 'higgs-server.pid');
      fs.writeFileSync(pidFile, '', 'utf8');
      execFileSync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path, '-InstallDir', tmpDir, '-StopServer'],
        { windowsHide: true, timeout: 15000 }
      );
      assert.equal(fs.existsSync(pidFile), false, '0-byte PID file should be removed by -StopServer');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// 3. scripts/lib/edge-tts-v2.mjs (AUD-604, AUD-370, AUD-369)
// ============================================================================

test('AUD-604: probeAudioDurationSec passes explicit timeout to ffprobe execFileSync', () => {
  const calls = [];
  const fakeExec = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return '4.25\n';
  };
  const dur = probeAudioDurationSec('sample.mp3', { execFileSyncImpl: fakeExec });
  assert.equal(dur, 4.25);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'ffprobe');
  assert.ok(Number.isFinite(calls[0].opts?.timeout) && calls[0].opts.timeout > 0);
});

test('AUD-369 & AUD-370: synthesizeRussianVoiceover forwards connectFn/timeoutMs and guards WinRT on non-Windows', async () => {
  const tmpDir = makeTempDir('edge-tts-');
  try {
    let connectCalls = 0;
    const fakeConnect = () => {
      connectCalls++;
      const sock = new EventEmitter();
      sock.write = () => {};
      sock.destroy = () => {};
      setImmediate(() => sock.emit('error', new Error('simulated_edge_offline')));
      return sock;
    };
    const fakeFetch = async () => {
      throw new Error('simulated_google_offline');
    };
    let psInvoked = false;
    const fakeExec = (cmd) => {
      if (cmd === 'powershell') psInvoked = true;
      throw new Error('simulated_winrt_failure');
    };

    // Non-Windows: must NOT invoke powershell and must preserve Edge + Google errors
    await assert.rejects(
      () => synthesizeRussianVoiceover(
        [{ id: 'seg1', text: 'Привет мир' }],
        tmpDir,
        {
          connectFn: fakeConnect,
          timeoutMs: 1234,
          maxEdgeAttempts: 1,
          fetchImpl: fakeFetch,
          execFileSyncImpl: fakeExec,
          platform: 'linux',
        }
      ),
      (err) => {
        assert.match(err.message, /simulated_edge_offline/);
        assert.match(err.message, /simulated_google_offline/);
        assert.equal(err.winRtError, undefined);
        return true;
      }
    );
    assert.ok(connectCalls >= 1, 'connectFn must be forwarded to synthesizeEdgeNeuralSegment');
    assert.equal(psInvoked, false, 'WinRT powershell must not be invoked on non-Windows');

    // Windows: invokes WinRT and preserves all three errors if WinRT also fails
    await assert.rejects(
      () => synthesizeRussianVoiceover(
        [{ id: 'seg2', text: 'Привет мир' }],
        tmpDir,
        {
          connectFn: fakeConnect,
          timeoutMs: 1234,
          maxEdgeAttempts: 1,
          fetchImpl: fakeFetch,
          execFileSyncImpl: fakeExec,
          platform: 'win32',
        }
      ),
      (err) => {
        assert.match(err.message, /simulated_edge_offline/);
        assert.match(err.message, /simulated_google_offline/);
        assert.match(err.message, /simulated_winrt_failure/);
        assert.ok(err.winRtError);
        return true;
      }
    );
    assert.equal(psInvoked, true, 'WinRT powershell should be attempted on win32');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. scripts/lib/gemini-media-engine.mjs (AUD-407, AUD-630, AUD-628, AUD-629, AUD-632)
// ============================================================================

test('AUD-407: extractWordsFromTranscribeResponse keeps numeric offsetMs in milliseconds', () => {
  const resp = {
    steps: [{
      content: [{
        words: [
          { word: 'Привет', offsetMs: 150, durationMs: 220 },
          { word: 'мир', offsetMs: 420, durationMs: 200 },
        ],
      }],
    }],
  };
  const parsed = extractWordsFromTranscribeResponse(resp, 'Привет мир');
  assert.equal(parsed.source, 'gemini-3.5-transcribe');
  assert.equal(parsed.words[0].offsetMs, 150);
  assert.equal(parsed.words[1].offsetMs, 420);
});

test('AUD-630: ensureDesignedChannelVoice does not pollute voice-profile.json on baseVoice or transient errors', async () => {
  const tmpDir = makeTempDir('gemini-voice-');
  try {
    const sharedPath = path.join(tmpDir, 'voice-profile.json');
    const existingProfile = {
      engine: 'gemini-voice-design',
      voiceId: 'voice_original_123',
      displayName: 'Original',
      languageCode: 'ru-RU',
    };
    fs.writeFileSync(sharedPath, JSON.stringify(existingProfile, null, 2), 'utf8');

    // Call with baseVoice should write only hashed profile, leaving voice-profile.json untouched
    const remixFetch = async (url, init) => {
      if (init?.method === 'POST' && url.endsWith('/voices')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 'voice_remix_999', display_name: 'Remix' }),
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    };
    const remixed = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'test-key',
      baseVoice: 'ru-ru-concierge-1',
      prompt: 'Custom remix prompt',
      fetchImpl: remixFetch,
    });
    assert.equal(remixed.voiceId, 'voice_remix_999');
    const afterRemix = JSON.parse(fs.readFileSync(sharedPath, 'utf8'));
    assert.equal(afterRemix.voiceId, 'voice_original_123', 'voice-profile.json must not be overwritten by baseVoice call');

    // Transient 500 error must not overwrite existing valid voice-profile.json with fallbackProfile
    const transientErrFetch = async () => ({
      ok: false,
      status: 500,
      text: async () => JSON.stringify({ error: { message: 'temporary outage' } }),
    });
    const fallback = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'test-key',
      prompt: 'Different prompt',
      fetchImpl: transientErrFetch,
    });
    assert.equal(fallback.engine, 'gemini-prebuilt-voice');
    const afterTransient = JSON.parse(fs.readFileSync(sharedPath, 'utf8'));
    assert.equal(afterTransient.voiceId, 'voice_original_123', 'voice-profile.json must survive transient errors');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-628: explicit provider="higgs" is honored even when custom fetchImpl is passed without enableLocalHiggs', async () => {
  const tmpDir = makeTempDir('gemini-higgs-explicit-');
  try {
    const wav = makePcm16Mono24kWav(0.4);
    const urls = [];
    const customFetch = async (url) => {
      urls.push(String(url));
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength),
      };
    };

    const studioRes = await synthesizeStudioRussianVoiceover(
      [{ id: 's1', text: 'Тест явного провайдера' }],
      tmpDir,
      { provider: 'higgs', fetchImpl: customFetch, quiet: true }
    );
    assert.equal(studioRes[0].engine, 'higgs-audio-v3');
    assert.ok(urls.some((u) => u.includes('/v1/audio/speech')));

    const monoRes = await synthesizeSingleTakeRussianMonologue(
      [{ id: 'm1', text: 'Один дубль теста' }],
      tmpDir,
      { provider: 'higgs', fetchImpl: customFetch, quiet: true }
    );
    assert.equal(monoRes[0].engine, 'higgs-audio-v3');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-629: alignMonologueWordsToSegments avoids NaN, clamps tight empty-words ranges, and monologue aligns normalized stems', async () => {
  // 1. Missing durationMs must default to 180 (never NaN)
  const alignedMissingDur = alignMonologueWordsToSegments(
    [{ text: 'привет', offsetMs: 100 }, { text: 'мир', offsetMs: 400 }],
    ['привет', 'мир']
  );
  assert.equal(alignedMissingDur.length, 2);
  for (const seg of alignedMissingDur) {
    assert.ok(Number.isFinite(seg.speechStartMs) && Number.isFinite(seg.speechEndMs));
    assert.ok(seg.speechEndMs >= seg.speechStartMs);
    for (const w of seg.words) {
      assert.equal(w.durationMs, 180);
    }
  }

  // 2. Empty words on tight range (< 400 * (segCount - 1)) must never invert speechStartMs > speechEndMs
  const alignedTight = alignMonologueWordsToSegments(
    [],
    ['раз', 'два', 'три', 'четыре', 'пять'],
    { speechStartMs: 100, speechEndMs: 500 }
  );
  assert.equal(alignedTight.length, 5);
  for (const seg of alignedTight) {
    assert.ok(seg.speechStartMs <= seg.speechEndMs, `inverted range: ${seg.speechStartMs} > ${seg.speechEndMs}`);
    assert.ok(seg.speechEndMs <= 500);
  }

  // 3. synthesizeSingleTakeRussianMonologue passes normalized segments (WebGL2 -> expanded tokens) to alignment
  const tmpDir = makeTempDir('mono-norm-');
  try {
    const wav = makePcm16Mono24kWav(1.0);
    const customFetch = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength),
    });
    const res = await synthesizeSingleTakeRussianMonologue(
      [
        { id: 'seg1', ttsText: 'Карта WebGL2 работает быстро' },
        { id: 'seg2', ttsText: 'Финал проверки' },
      ],
      tmpDir,
      { provider: 'higgs', fetchImpl: customFetch, quiet: true }
    );
    assert.equal(res.length, 2);
    assert.ok(res[0].words.length >= 4, 'Normalized WebGL2 expansion tokens should stay aligned to seg1');
    assert.ok(res[1].words.length >= 2, 'seg2 should receive its own words');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-632: gemini-media-engine validates outDir and rejects truncated/invalid monologue WAV/JSON cache hits', async () => {
  await assert.rejects(
    () => synthesizeStudioRussianVoiceover([{ id: 's1', text: 'x' }], '   ', { provider: 'higgs' }),
    /non-empty outDir/i
  );
  await assert.rejects(
    () => synthesizeSingleTakeRussianMonologue([{ id: 's1', text: 'x' }], '', { provider: 'higgs' }),
    /non-empty outDir/i
  );

  const tmpDir = makeTempDir('mono-cache-');
  try {
    const wav = makePcm16Mono24kWav(0.4);
    let fetchCount = 0;
    const customFetch = async () => {
      fetchCount++;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength),
      };
    };

    const first = await synthesizeSingleTakeRussianMonologue(
      [{ id: 'm1', text: 'Проверка кэша' }],
      tmpDir,
      { provider: 'higgs', fetchImpl: customFetch, quiet: true }
    );
    assert.equal(fetchCount, 1);
    assert.equal(first[0].cached, false);

    // Corrupt WAV to 0 bytes -> must NOT be served as a cache hit
    fs.writeFileSync(first[0].audioPath, Buffer.alloc(0));
    const second = await synthesizeSingleTakeRussianMonologue(
      [{ id: 'm1', text: 'Проверка кэша' }],
      tmpDir,
      { provider: 'higgs', fetchImpl: customFetch, quiet: true }
    );
    assert.equal(fetchCount, 2, '0-byte WAV must invalidate cache hit');
    assert.equal(second[0].cached, false);

    // Corrupt JSON metadata durationSec to 0 -> must NOT be served as a cache hit
    const metaPath = first[0].audioPath.replace(/\.wav$/i, '.json');
    const badMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    badMeta[0].durationSec = 0;
    fs.writeFileSync(metaPath, JSON.stringify(badMeta), 'utf8');
    const third = await synthesizeSingleTakeRussianMonologue(
      [{ id: 'm1', text: 'Проверка кэша' }],
      tmpDir,
      { provider: 'higgs', fetchImpl: customFetch, quiet: true }
    );
    assert.equal(fetchCount, 3, 'durationSec <= 0 metadata must invalidate cache hit');
    assert.equal(third[0].cached, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. scripts/lib/higgs-tts-local.mjs (AUD-670, AUD-643, AUD-722)
// ============================================================================

test('AUD-670: synthesizeHiggsV3Segment passes explicit timeout to ffmpeg transcode', async () => {
  const tmpDir = makeTempDir('higgs-ffmpeg-');
  try {
    const nonWavBuf = Buffer.from('ID3fake-mp3-payload-bytes');
    const outWav = path.join(tmpDir, 'out.wav');
    const validWav = makePcm16Mono24kWav(0.3);
    const execCalls = [];
    const fakeExec = (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
      if (cmd === 'ffmpeg') {
        // Write valid WAV to the last argument (temp output path)
        fs.writeFileSync(args[args.length - 1], validWav);
      }
      return '';
    };
    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => nonWavBuf.buffer.slice(nonWavBuf.byteOffset, nonWavBuf.byteOffset + nonWavBuf.byteLength),
    });

    const res = await synthesizeHiggsV3Segment({
      text: 'Тест транскодинга',
      outWavPath: outWav,
      fetchImpl: fakeFetch,
      execFileSyncImpl: fakeExec,
      ffmpegTimeoutMs: 12345,
    });
    assert.equal(res.engine, 'higgs-audio-v3');
    const ffCall = execCalls.find((c) => c.cmd === 'ffmpeg');
    assert.ok(ffCall, 'ffmpeg should be called for non-WAV payload');
    assert.equal(ffCall.opts?.timeout, 12345);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-643 & AUD-722: higgs-tts-local validates outDir/Windows chars, hashes sampling params, cleans stale refreshTts meta, checks WAV size', async () => {
  await assert.rejects(
    () => synthesizeHiggsRussianVoiceover([{ id: 'ok', text: 'x' }], ''),
    /non-empty outDir/i
  );

  const tmpDir = makeTempDir('higgs-cache-');
  try {
    for (const badId of ['a?b', 'a*b', 'a<b', 'a>b', 'a"b', 'a|b', '../escape']) {
      await assert.rejects(
        () => synthesizeHiggsRussianVoiceover([{ id: badId, text: 'x' }], tmpDir),
        /Invalid voiceover segment id/i
      );
    }

    const wav = makePcm16Mono24kWav(0.35);
    let calls = 0;
    const fakeFetch = async () => {
      calls++;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength),
      };
    };

    const r1 = await synthesizeHiggsRussianVoiceover(
      [{ id: 'seg1', text: 'Тест параметров' }],
      tmpDir,
      { fetchImpl: fakeFetch, seed: 101, temperature: 0.7, quiet: true }
    );
    assert.equal(calls, 1);

    // Changing seed must produce a different cacheKey and trigger synthesis
    const r2 = await synthesizeHiggsRussianVoiceover(
      [{ id: 'seg1', text: 'Тест параметров' }],
      tmpDir,
      { fetchImpl: fakeFetch, seed: 202, temperature: 0.7, quiet: true }
    );
    assert.equal(calls, 2);
    assert.notEqual(r1[0].audioPath, r2[0].audioPath);

    // Truncated WAV (<44 bytes) must not hit cache
    fs.writeFileSync(r1[0].audioPath, Buffer.alloc(12));
    const r3 = await synthesizeHiggsRussianVoiceover(
      [{ id: 'seg1', text: 'Тест параметров' }],
      tmpDir,
      { fetchImpl: fakeFetch, seed: 101, temperature: 0.7, quiet: true }
    );
    assert.equal(calls, 3);
    assert.equal(r3[0].cached, false);

    // refreshTts with failing fetch must unlink stale metaPath before failing
    const metaPath = r1[0].audioPath.replace(/\.wav$/i, '.json');
    assert.equal(fs.existsSync(metaPath), true);
    await assert.rejects(
      () => synthesizeHiggsRussianVoiceover(
        [{ id: 'seg1', text: 'Тест параметров' }],
        tmpDir,
        {
          fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'fail' }),
          seed: 101,
          temperature: 0.7,
          refreshTts: true,
          quiet: true,
        }
      )
    );
    assert.equal(fs.existsSync(metaPath), false, 'stale metaPath must be unlinked on refreshTts');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. scripts/showcase-8m-html.mjs (AUD-649, AUD-733, AUD-732)
// ============================================================================

test('AUD-649: highlightTsLine tokenizes double-quoted strings and prevents overlapping spans inside strings', () => {
  const line = `const url = "https://example.com/import"; const a = 'http://const // not comment'; // real comment`;
  const html = highlightTsLine(line);
  assert.ok(
    html.includes('<span class="tok-str">&quot;https://example.com/import&quot;</span>'),
    'double-quoted string should be wrapped as a single .tok-str token'
  );
  assert.ok(
    html.includes('<span class="tok-str">\'http://const // not comment\'</span>'),
    'single-quoted string with // and keyword must not be split by .tok-com/.tok-kw'
  );
  assert.ok(
    html.includes('<span class="tok-com">// real comment</span>'),
    'trailing comment should still be wrapped in .tok-com'
  );
  // Balanced span tags check
  const opens = (html.match(/<span /g) || []).length;
  const closes = (html.match(/<\/span>/g) || []).length;
  assert.equal(opens, closes, 'span tags must be balanced');
});

test('AUD-733 & AUD-732: buildShowcaseHtml escapes </script> in inline JSON and uses ../../.cache/showcase-8m-frames/ for interactive mode', () => {
  const html = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 5,
      chapters: [{ id: 'ch1', title: 'Ch </script><img src=x>', startSec: 0, endSec: 5, accent: '#14b8a6' }],
      scenes: [{
        id: 's1',
        chapterIndex: 0,
        title: 'Scene </script>',
        stageMode: 'ide_cockpit',
        initialFrameKey: 'cockpit_idle',
        startSec: 0,
        endSec: 5,
        durationSec: 5,
        callouts: [{ label: '<5 мс & Blast </script>', accent: '#2dd4bf' }],
      }],
    },
    subtitles: [{ startMs: 0, endMs: 1000, text: '<script>alert(1)</script>', words: [{ text: '<tag>', startMs: 0, endMs: 500 }] }],
    manifest: {
      rects: {},
      states: { cockpit_idle: 'cockpit-idle.png' },
      clips: {},
      codeExcerpts: {},
    },
  });

  // AUD-733: inline script must contain only the single real closing </script> tag
  const scriptCloseCount = (html.match(/<\/script>/gi) || []).length;
  assert.equal(scriptCloseCount, 1, 'inline JSON must escape </script> so only the real closing </script> exists');
  assert.ok(html.includes('\\u003c/script>'), 'JSON payload should escape < as \\u003c');

  // AUD-732: non-capture interactive mode points to ../../.cache/showcase-8m-frames/
  assert.ok(
    html.includes("(isCapture ? '/' : '../../.cache/') + 'showcase-8m-frames/'"),
    'interactive mode must resolve frames relative to ../../.cache/showcase-8m-frames/'
  );
});

function createShowcaseHtmlRuntime(html, { search = '' } = {}) {
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch, 'Generated showcase HTML must contain inline <script>');

  const elements = new Map();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      contains: (c) => set.has(c),
      toggle: (c, force) => {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return Boolean(force);
      },
    };
  };
  const makeEl = (id) => {
    const attrs = new Map();
    const listeners = new Map();
    let currentTimeVal = 0;
    const seekHistory = [];
    const el = {
      id,
      style: {
        setProperty(k, v) { this[k] = v; },
      },
      classList: makeClassList(),
      textContent: '',
      innerHTML: '',
      value: '0',
      complete: true,
      readyState: 0,
      duration: Number.NaN,
      offsetWidth: 1920,
      offsetHeight: 1080,
      src: '',
      seekHistory,
      listenerCounts: new Map(),
      get currentTime() { return currentTimeVal; },
      set currentTime(v) {
        currentTimeVal = Number(v);
        seekHistory.push({
          t: currentTimeVal,
          hadSeekedListener: (listeners.get('seeked')?.length || 0) > 0,
        });
      },
      load() {},
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : (k === 'src' ? el.src : null); },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getBoundingClientRect() { return { left: 0, top: 0, width: 1920, height: 1080 }; },
      querySelectorAll() { return []; },
      addEventListener(type, fn, opts) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push({ fn, once: Boolean(opts?.once) });
        el.listenerCounts.set(type, (el.listenerCounts.get(type) || 0) + 1);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type);
        if (!arr) return;
        const idx = arr.findIndex((item) => item.fn === fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatch(type) {
        const arr = [...(listeners.get(type) || [])];
        for (const item of arr) {
          if (item.once) el.removeEventListener(type, item.fn);
          item.fn({ target: el });
        }
      },
    };
    return el;
  };

  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  };

  const documentMock = {
    body: { classList: makeClassList() },
    activeElement: null,
    getElementById: (id) => getEl(id),
    querySelectorAll: () => [],
  };
  const windowMock = {
    location: { search },
    innerWidth: 1920,
    innerHeight: 1080,
    addEventListener: () => {},
    requestAnimationFrame: (cb) => {
      cb(0);
      return 1;
    },
  };

  const runner = new Function('window', 'document', 'URLSearchParams', scriptMatch[1]);
  runner(windowMock, documentMock, URLSearchParams);
  const timeline = windowMock.__timelines?.[SHOWCASE_META.compositionId];
  assert.ok(timeline, 'Inline script must register window.__timelines[compositionId]');
  return { window: windowMock, document: documentMock, timeline, getEl };
}

test('AUD-825: world-space hoverRing, click ripples, and map radar pulses declare z-index above live video clips', () => {
  const html = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 5,
      chapters: [{ id: 'ch1', title: 'Ch1', startSec: 0, endSec: 5, accent: '#14b8a6' }],
      scenes: [{
        id: 's1', chapterIndex: 0, title: 'S1', stageMode: 'project_map',
        initialFrameKey: 'map_folders', startSec: 0, endSec: 5, durationSec: 5,
      }],
    },
    subtitles: [],
    manifest: { rects: {}, states: {}, clips: {}, codeExcerpts: {} },
  });

  const readZIndex = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(html);
    assert.ok(m, `CSS block for ${selector} must exist`);
    const zm = /z-index\s*:\s*(\d+)/.exec(m[1]);
    assert.ok(zm, `${selector} must declare explicit z-index`);
    return Number(zm[1]);
  };

  const videoZ = readZIndex('.live-clip-video');
  const specularZ = readZIndex('.win-specular');
  const hudZ = readZIndex('.hud-overlay');
  const radarZ = readZIndex('.map-radar-pulse');
  const hoverZ = readZIndex('.target-hover-ring');
  const rippleZ = readZIndex('.click-ripple');
  const rippleOuterZ = readZIndex('.click-ripple-outer');

  assert.ok(radarZ > videoZ, `.map-radar-pulse (${radarZ}) must paint above .live-clip-video (${videoZ})`);
  assert.ok(hoverZ > specularZ && hoverZ < hudZ, `.target-hover-ring (${hoverZ}) must be above .win-specular (${specularZ}) and below .hud-overlay (${hudZ})`);
  assert.ok(rippleZ > specularZ && rippleZ < hudZ, `.click-ripple (${rippleZ}) must be above .win-specular (${specularZ}) and below .hud-overlay (${hudZ})`);
  assert.ok(rippleOuterZ > specularZ && rippleOuterZ < hudZ, `.click-ripple-outer (${rippleOuterZ}) must be above .win-specular (${specularZ}) and below .hud-overlay (${hudZ})`);
});

test('AUD-828: hoverRing and pointer cursor never leak across viewSwitches or incompatible stage modes', () => {
  const s01Spec = SCENES_SPEC.find((s) => s.id === 's01');
  const s02Spec = SCENES_SPEC.find((s) => s.id === 's02');
  assert.ok(s01Spec && s02Spec);

  const html = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 40,
      chapters: [{ id: 'ch1', title: 'Ch1', startSec: 0, endSec: 40, accent: '#14b8a6' }],
      scenes: [
        { ...s01Spec, startSec: 0, endSec: 20, durationSec: 20 },
        { ...s02Spec, startSec: 20, endSec: 40, durationSec: 20 },
      ],
    },
    subtitles: [],
    manifest: {
      states: {
        cockpit_auto_ws: 'states/cockpit_auto_ws.png',
        cockpit_vite_ws: 'states/cockpit_vite_ws.png',
        map_lens_cycles: 'states/map_lens_cycles.png',
      },
      rects: {
        'map:hubNodeScreen': { x: 400, y: 300, w: 120, h: 80, cx: 460, cy: 340 },
        'cockpit:btnPanelWorkspace': { x: 200, y: 60, w: 180, h: 28, cx: 290, cy: 74 },
        'cockpit:topRamLivePill': { x: 320, y: 20, w: 140, h: 24, cx: 390, cy: 32 },
      },
      clips: {},
      codeExcerpts: {},
    },
  });

  const { timeline, getEl } = createShowcaseHtmlRuntime(html);

  // s01 p=0.58 (project_map, at end of map:hubNodeScreen action 0.47..0.58) -> hoverRing & cursor visible
  timeline.seek(20 * 0.58);
  assert.equal(getEl('hoverRing').style.opacity, '1');
  assert.equal(getEl('hudCursor').style.opacity, '1');

  // s01 p=0.65 (ide_cockpit after viewSwitch at 0.64; prior map action ended at 0.58) -> all hidden
  timeline.seek(20 * 0.65);
  assert.equal(getEl('hoverRing').style.opacity, '0', 's01 map hoverRing must not leak into ide_cockpit');
  assert.equal(getEl('hudCursor').style.opacity, '0', 's01 stale cursor must hide after viewSwitch');
  assert.equal(getEl('clickRipple').style.opacity, '0');
  assert.equal(getEl('clickRippleOuter').style.opacity, '0');

  // s02 p=0.59 (hero_cockpit, at end of cockpit:topRamLivePill 0.49..0.59) -> visible
  timeline.seek(20 + 20 * 0.59);
  assert.equal(getEl('hoverRing').style.opacity, '1');
  assert.equal(getEl('hudCursor').style.opacity, '1');

  // s02 p=0.69 (project_map after viewSwitch at 0.68; prior cockpit action ended at 0.59) -> hidden
  timeline.seek(20 + 20 * 0.69);
  assert.equal(getEl('hoverRing').style.opacity, '0', 's02 cockpit hoverRing must not leak into project_map');
  assert.equal(getEl('hudCursor').style.opacity, '0');

  // s02 p=0.86 (ide_cockpit after viewSwitch at 0.85; prior map action ended at 0.81) -> hidden
  timeline.seek(20 + 20 * 0.86);
  assert.equal(getEl('hoverRing').style.opacity, '0', 's02 map hoverRing must not leak into ide_cockpit');
  assert.equal(getEl('hudCursor').style.opacity, '0');

  // Direct incompatible targetRect without prior viewSwitch must also hide hoverRing & cursor
  const mismatchHtml = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 10,
      chapters: [{ id: 'ch1', title: 'Ch1', startSec: 0, endSec: 10, accent: '#14b8a6' }],
      scenes: [{
        id: 'sm', chapterIndex: 0, title: 'Mismatch', stageMode: 'project_map',
        initialFrameKey: 'map_lens_cycles', startSec: 0, endSec: 10, durationSec: 10,
        cursorScript: [{ startP: 0.1, endP: 0.5, targetRect: 'cockpit:topRamLivePill', pointer: true, click: true }],
      }],
    },
    subtitles: [],
    manifest: {
      states: {},
      rects: { 'cockpit:topRamLivePill': { x: 100, y: 20, w: 120, h: 24, cx: 160, cy: 32 } },
      clips: {},
      codeExcerpts: {},
    },
  });
  const mismatchRt = createShowcaseHtmlRuntime(mismatchHtml);
  mismatchRt.timeline.seek(5.0);
  assert.equal(mismatchRt.getEl('hoverRing').style.opacity, '0');
  assert.equal(mismatchRt.getEl('hudCursor').style.opacity, '0');
});

test('AUD-824: computeCameraTransform anchors non-cut whip-pans at k1.atP, applies cut punch cleanly at exact cut frames, and clamps out-of-bounds p', () => {
  const parseScale = (transformStr) => {
    const m = /scale\(([0-9.]+)\)/.exec(transformStr || '');
    assert.ok(m, `Expected scale(...) in transform "${transformStr}"`);
    return Number(m[1]);
  };

  const html = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 30,
      chapters: [{ id: 'ch1', title: 'Ch1', startSec: 0, endSec: 30, accent: '#14b8a6' }],
      scenes: [
        {
          id: 's_cam', chapterIndex: 0, title: 'Cam', stageMode: 'hero_cockpit',
          initialFrameKey: 'cockpit_auto_ws', startSec: 0, endSec: 20, durationSec: 20,
          cameraKeyframes: [
            { atP: 0.00, zoom: 1.0, stagePoint: { x: 960, y: 540 }, anchorX: 960, anchorY: 540 },
            { atP: 0.28, zoom: 2.0, stagePoint: { x: 1100, y: 200 }, anchorX: 960, anchorY: 540, cut: true },
            { atP: 0.48, zoom: 1.4, stagePoint: { x: 1500, y: 780 }, anchorX: 960, anchorY: 540 },
            { atP: 0.68, zoom: 1.8, stagePoint: { x: 420, y: 520 }, anchorX: 960, anchorY: 540, cut: true },
            { atP: 1.00, zoom: 1.1, stagePoint: { x: 960, y: 540 }, anchorX: 960, anchorY: 540 },
          ],
        },
        {
          id: 's_bounds', chapterIndex: 0, title: 'Bounds', stageMode: 'hero_cockpit',
          initialFrameKey: 'cockpit_auto_ws', startSec: 20, endSec: 30, durationSec: 10,
          cameraKeyframes: [
            { atP: 0.20, zoom: 1.25, stagePoint: { x: 960, y: 540 }, anchorX: 960, anchorY: 540 },
            { atP: 0.80, zoom: 1.90, stagePoint: { x: 960, y: 540 }, anchorX: 960, anchorY: 540 },
          ],
        },
      ],
    },
    subtitles: [],
    manifest: { rects: {}, states: {}, clips: {}, codeExcerpts: {} },
  });

  const { timeline, getEl } = createShowcaseHtmlRuntime(html);

  // Exact cut boundary p=0.28 (t=5.6): must apply kfs[1] cut punch (2.0 * 1.04 = 2.08), not holdProgress 1.028 jump
  timeline.seek(20 * 0.28);
  const zAtCut1 = parseScale(getEl('cameraRig').style.transform);
  assert.ok(Math.abs(zAtCut1 - 2.08) < 0.002, `Expected cut punch zoom ~2.08 at p=0.28, got ${zAtCut1}`);

  // Mid-interval p=0.36 (t=7.2): must still hold kfs[1] (~2.0..2.056), NOT have prematurely whip-panned to kfs[2] (1.4)
  timeline.seek(20 * 0.36);
  const zMidHold = parseScale(getEl('cameraRig').style.transform);
  assert.ok(zMidHold >= 2.0 && zMidHold <= 2.06, `Expected camera to hold kfs[1] zoom (~2.0..2.06) at p=0.36, got ${zMidHold}`);

  // Inside late whip-pan window [transStart=0.459..0.48]: p=0.465 must be easing between 2.0 and 1.4
  timeline.seek(20 * 0.465);
  const zDuringWhip = parseScale(getEl('cameraRig').style.transform);
  assert.ok(zDuringWhip > 1.41 && zDuringWhip < 1.99, `Expected active whip-pan between 1.4 and 2.0 at p=0.465, got ${zDuringWhip}`);

  // Exact arrival at kfs[2] p=0.48: smoothly reaches 1.400 with zero jump
  timeline.seek(20 * 0.48);
  const zAtArrive = parseScale(getEl('cameraRig').style.transform);
  assert.ok(Math.abs(zAtArrive - 1.4) < 0.002, `Expected zoom 1.4 at p=0.48, got ${zAtArrive}`);

  // Exact cut boundary p=0.68: kfs[3] cut punch (1.8 * 1.04 = 1.872), not kfs[2] hold jump
  timeline.seek(20 * 0.68);
  const zAtCut2 = parseScale(getEl('cameraRig').style.transform);
  assert.ok(Math.abs(zAtCut2 - 1.872) < 0.002, `Expected cut punch zoom ~1.872 at p=0.68, got ${zAtCut2}`);

  // Out-of-bounds clamping: before kfs[0].atP (0.20) holds 1.25; after kfs[last].atP (0.80) holds 1.90
  timeline.seek(20 + 0.5);
  assert.ok(Math.abs(parseScale(getEl('cameraRig').style.transform) - 1.25) < 0.002);
  timeline.seek(20 + 9.5);
  assert.ok(Math.abs(parseScale(getEl('cameraRig').style.transform) - 1.90) < 0.002);
});

test('AUD-826: interactive timeline.seek() seeks active <video> clips immediately or on loadedmetadata without racing __seekAsync', async () => {
  const makeHtml = () => buildShowcaseHtml({
    timeline: {
      totalDurationSec: 12,
      chapters: [{ id: 'ch1', title: 'Ch1', startSec: 0, endSec: 12, accent: '#14b8a6' }],
      scenes: [{
        id: 's_vid', chapterIndex: 0, title: 'LiveClip', stageMode: 'hero_cockpit',
        initialFrameKey: 'cockpit_auto_ws', startSec: 0, endSec: 12, durationSec: 12,
        viewSwitches: [
          { atP: 0.0, stageMode: 'hero_cockpit', frameKey: 'cockpit_auto_ws', liveClipKey: 'clip_demo', clipStartSec: 0 },
          { atP: 0.8, stageMode: 'ide_cockpit', frameKey: 'cockpit_auto_ws' },
        ],
      }],
    },
    subtitles: [],
    manifest: {
      rects: {},
      states: { cockpit_auto_ws: 'states/cockpit_auto_ws.png' },
      clips: { clip_demo: { path: 'clips/demo.mp4', durationSec: 6.0 } },
      codeExcerpts: {},
    },
  });

  // 1. Interactive mode (isCapture === false): readyState < 1 defers to one-shot loadedmetadata, coalescing rapid scrubs
  const interactive = createShowcaseHtmlRuntime(makeHtml(), { search: '' });
  const vid = interactive.getEl('heroCockpitVideo');
  assert.equal(vid.readyState, 0);

  interactive.timeline.seek(1.2);
  interactive.timeline.seek(3.4);
  assert.equal(vid.classList.contains('active'), true);
  assert.equal(vid.currentTime, 0, 'Must not seek before metadata is ready');
  assert.equal(vid.listenerCounts.get('loadedmetadata'), 1, 'Repeated scrubs must register only a single loadedmetadata listener');

  // Metadata arrives -> seeks to latest desired timestamp (3.4)
  vid.readyState = 1;
  vid.duration = 6.0;
  vid.dispatch('loadedmetadata');
  assert.ok(Math.abs(vid.currentTime - 3.4) < 0.01, `Expected loadedmetadata seek to 3.4, got ${vid.currentTime}`);

  // Once readyState >= 1, subsequent timeline.seek() advances video directly when delta > 0.05s
  const seeksBefore = vid.seekHistory.length;
  interactive.timeline.seek(3.42);
  assert.equal(vid.seekHistory.length, seeksBefore, 'Tiny <=0.05s delta should not redundantly seek');

  interactive.timeline.seek(4.8);
  assert.equal(vid.seekHistory.length, seeksBefore + 1);
  assert.ok(Math.abs(vid.currentTime - 4.8) < 0.01, `Expected direct seek to 4.8, got ${vid.currentTime}`);

  // 2. Capture mode __seekAsync(t): must defer seeking to syncActiveVideosReady() so seeked listener is attached first
  const capture = createShowcaseHtmlRuntime(makeHtml(), { search: '?capture=1' });
  const capVid = capture.getEl('heroCockpitVideo');
  assert.equal(capVid.listenerCounts.get('loadedmetadata') || 0, 0, 'Initial applyTime(0) in ?capture=1 must not attach interactive onMeta');
  assert.equal(capVid.seekHistory.length, 0);
  capVid.readyState = 4;
  capVid.duration = 6.0;
  const origSetter = Object.getOwnPropertyDescriptor(capVid, 'currentTime').set;
  Object.defineProperty(capVid, 'currentTime', {
    get: Object.getOwnPropertyDescriptor(capVid, 'currentTime').get,
    set(v) {
      origSetter.call(capVid, v);
      queueMicrotask(() => capVid.dispatch('seeked'));
    },
    configurable: true,
  });

  await capture.window.__seekAsync(2.5);
  assert.equal(capVid.seekHistory.length, 1);
  assert.equal(capVid.seekHistory[0].hadSeekedListener, true, '__seekAsync must attach seeked listener before setting currentTime');
  assert.ok(Math.abs(capVid.currentTime - 2.5) < 0.01);

  // 3. Capture mode with readyState === 0 & non-zero clipStartSec at t=0: loadedmetadata firing during syncActiveVideosReady() must NOT race __seekAsync
  const htmlWithStartOffset = buildShowcaseHtml({
    timeline: {
      totalDurationSec: 12,
      chapters: [{ id: 'ch1', title: 'Ch1', startSec: 0, endSec: 12, accent: '#14b8a6' }],
      scenes: [{
        id: 's_vid_off', chapterIndex: 0, title: 'LiveClipOffset', stageMode: 'hero_cockpit',
        initialFrameKey: 'cockpit_auto_ws', startSec: 0, endSec: 12, durationSec: 12,
        viewSwitches: [
          { atP: 0.0, stageMode: 'hero_cockpit', frameKey: 'cockpit_auto_ws', liveClipKey: 'clip_demo', clipStartSec: 1.5 },
        ],
      }],
    },
    subtitles: [],
    manifest: {
      rects: {},
      states: { cockpit_auto_ws: 'states/cockpit_auto_ws.png' },
      clips: { clip_demo: { path: 'clips/demo.mp4', durationSec: 6.0 } },
      codeExcerpts: {},
    },
  });
  const capCold = createShowcaseHtmlRuntime(htmlWithStartOffset, { search: '?capture=1' });
  const coldVid = capCold.getEl('heroCockpitVideo');
  assert.equal(coldVid.readyState, 0);
  assert.equal(coldVid.listenerCounts.get('loadedmetadata') || 0, 0, '?capture=1 init must not register loadedmetadata listener');
  const coldOrigSetter = Object.getOwnPropertyDescriptor(coldVid, 'currentTime').set;
  Object.defineProperty(coldVid, 'currentTime', {
    get: Object.getOwnPropertyDescriptor(coldVid, 'currentTime').get,
    set(v) {
      coldOrigSetter.call(coldVid, v);
      queueMicrotask(() => coldVid.dispatch('seeked'));
    },
    configurable: true,
  });

  const seekPromise = capCold.window.__seekAsync(2.5); // targetSec = (1.5 + 2.5) % 6.0 = 4.0
  await new Promise((r) => setTimeout(r, 0));
  coldVid.duration = 6.0;
  coldVid.readyState = 1;
  coldVid.dispatch('loadedmetadata');
  coldVid.readyState = 2;
  coldVid.dispatch('loadeddata');
  await seekPromise;

  assert.equal(coldVid.seekHistory.length, 1, 'loadedmetadata during syncActiveVideosReady must not trigger a stray seek');
  assert.equal(coldVid.seekHistory[0].hadSeekedListener, true);
  assert.ok(Math.abs(coldVid.seekHistory[0].t - 4.0) < 0.01, `Expected single controlled seek to 4.0, got ${JSON.stringify(coldVid.seekHistory)}`);

  // 4. Even if interactive timeline.seek() registered onMeta first, a subsequent __seekAsync() cancels/suppresses it
  const mixed = createShowcaseHtmlRuntime(htmlWithStartOffset, { search: '' });
  const mixVid = mixed.getEl('heroCockpitVideo');
  assert.equal(mixVid.listenerCounts.get('loadedmetadata'), 1);
  const mixOrigSetter = Object.getOwnPropertyDescriptor(mixVid, 'currentTime').set;
  Object.defineProperty(mixVid, 'currentTime', {
    get: Object.getOwnPropertyDescriptor(mixVid, 'currentTime').get,
    set(v) {
      mixOrigSetter.call(mixVid, v);
      queueMicrotask(() => mixVid.dispatch('seeked'));
    },
    configurable: true,
  });

  const mixSeekPromise = mixed.window.__seekAsync(2.5);
  await new Promise((r) => setTimeout(r, 0));
  mixVid.duration = 6.0;
  mixVid.readyState = 1;
  mixVid.dispatch('loadedmetadata');
  mixVid.readyState = 2;
  mixVid.dispatch('loadeddata');
  await mixSeekPromise;

  assert.equal(mixVid.seekHistory.length, 1, 'Prior interactive onMeta must be cancelled/suppressed during __seekAsync');
  assert.equal(mixVid.seekHistory[0].hadSeekedListener, true);
  assert.ok(Math.abs(mixVid.seekHistory[0].t - 4.0) < 0.01);
});
