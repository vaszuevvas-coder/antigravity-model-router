import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildHiggsWeightedWordTimings,
  isHiggsTtsServerAvailable,
  prepareHiggsTranscript,
  resolveHiggsTtsConfig,
  synthesizeHiggsRussianVoiceover,
  synthesizeHiggsV3Segment,
} from '../scripts/lib/higgs-tts-local.mjs';
import {
  synthesizeSingleTakeRussianMonologue,
  synthesizeStudioRussianVoiceover,
} from '../scripts/lib/gemini-media-engine.mjs';
import { synthesizeAllShowcaseVoices } from '../scripts/showcase-8m-audio.mjs';

registerSuiteLifecycle(test);

const HIGGS_ENV_KEYS = Array.from(new Set([
  'HIGGS_TTS_URL',
  'HIGGS_API_KEY',
  'HIGGS_TTS_MODEL',
  'HIGGS_TTS_VOICE',
  'TTS_PROVIDER',
  'HIGGS_REF_AUDIO',
  'HIGGS_REF_TEXT',
  ...Object.keys(process.env).filter((k) => k === 'TTS_PROVIDER' || k.startsWith('HIGGS_')),
]));
const prevHiggsEnv = {};
for (const key of HIGGS_ENV_KEYS) {
  prevHiggsEnv[key] = process.env[key];
  delete process.env[key];
}
test.after(() => {
  for (const key of HIGGS_ENV_KEYS) {
    if (prevHiggsEnv[key] === undefined) delete process.env[key];
    else process.env[key] = prevHiggsEnv[key];
  }
});

function makeTestPcm16Wav(durationSec = 1.6, sampleRate = 24000) {
  const samples = Math.round(durationSec * sampleRate);
  const dataBytes = samples * 2;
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
  const startActive = Math.round(sampleRate * 0.08);
  const endActive = samples - Math.round(sampleRate * 0.12);
  for (let i = startActive; i < endActive; i++) {
    const amp = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 7000);
    buf.writeInt16LE(amp, 44 + i * 2);
  }
  return buf;
}

test('resolveHiggsTtsConfig normalizes URL, auth key, and provider flags', () => {
  const defCfg = resolveHiggsTtsConfig({});
  assert.equal(defCfg.baseUrl, 'http://127.0.0.1:7077');
  assert.equal(defCfg.speechUrl, 'http://127.0.0.1:7077/v1/audio/speech');
  assert.equal(defCfg.voiceCloneUrl, 'http://127.0.0.1:7077/v1/higgs/voice-clone');
  assert.equal(defCfg.model, 'current');
  assert.equal(defCfg.provider, 'auto');

  const custom = resolveHiggsTtsConfig({
    higgsUrl: 'http://127.0.0.1:8000/v1/',
    higgsApiKey: 'test-secret',
    higgsModel: 'bosonai/higgs-audio-v3-tts-4b',
    higgsVoice: 'speaker:vasili',
    provider: 'HIGGS',
  });
  assert.equal(custom.baseUrl, 'http://127.0.0.1:8000');
  assert.equal(custom.speechUrl, 'http://127.0.0.1:8000/v1/audio/speech');
  assert.equal(custom.apiKey, 'test-secret');
  assert.equal(custom.voice, 'speaker:vasili');
  assert.equal(custom.provider, 'higgs');
});

test('isHiggsTtsServerAvailable checks /health, falls back to /v1/models on 404, and respects provider overrides', async () => {
  assert.equal(await isHiggsTtsServerAvailable({ provider: 'gemini', fetchImpl: async () => new Response('ok', { status: 200 }) }), false);
  assert.equal(await isHiggsTtsServerAvailable({ provider: 'edge', fetchImpl: async () => new Response('ok', { status: 200 }) }), false);

  const okHealth = await isHiggsTtsServerAvailable({
    fetchImpl: async (url) => {
      assert.ok(String(url).endsWith('/health'));
      return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
    },
  });
  assert.equal(okHealth, true);

  let seenAuth = '';
  const fallbackModels = await isHiggsTtsServerAvailable({
    higgsApiKey: 'abc-123',
    fetchImpl: async (url, init = {}) => {
      if (String(url).endsWith('/health')) return new Response('not found', { status: 404 });
      if (String(url).endsWith('/v1/models')) {
        seenAuth = init.headers?.Authorization || '';
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response('err', { status: 500 });
    },
  });
  assert.equal(fallbackModels, true);
  assert.equal(seenAuth, 'Bearer abc-123');

  const down = await isHiggsTtsServerAvailable({
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(down, false);
});

test('prepareHiggsTranscript preserves <|category:tag|> control tags and buildHiggsWeightedWordTimings strips them cleanly', () => {
  const raw = '<|emotion:contemplation|><|sfx:sigh|> Ах, <breath> смотри, сколько памяти экономит модель!';
  const prepared = prepareHiggsTranscript(raw);
  assert.match(prepared, /^<\|emotion:contemplation\|><\|sfx:sigh\|>Ах,/);
  assert.match(prepared, /<\|prosody:pause\|>/);

  const words = buildHiggsWeightedWordTimings(prepared, 100, 3100);
  assert.ok(words.length >= 6);
  for (const w of words) {
    assert.doesNotMatch(w.text, /<\|/);
    assert.doesNotMatch(w.text, /\|>/);
  }
});

test('synthesizeHiggsV3Segment handles plain TTS, Bearer auth, voice-clone, and SGLang 404 fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'higgs-seg-'));
  const wavBytes = makeTestPcm16Wav(1.4);
  try {
    let seenUrl = '';
    let seenAuth = '';
    let seenBody = null;
    const res1 = await synthesizeHiggsV3Segment({
      text: '<|emotion:enthusiasm|>Привет, это тест!',
      outWavPath: path.join(tmpDir, 'plain.wav'),
      higgsApiKey: 'studio-key-1',
      higgsVoice: 'speaker:host',
      fetchImpl: async (url, init = {}) => {
        seenUrl = String(url);
        seenAuth = init.headers?.Authorization || '';
        seenBody = JSON.parse(init.body);
        return new Response(wavBytes, { status: 200 });
      },
    });
    assert.equal(seenUrl, 'http://127.0.0.1:7077/v1/audio/speech');
    assert.equal(seenAuth, 'Bearer studio-key-1');
    assert.equal(seenBody.voice, 'speaker:host');
    assert.equal(seenBody.response_format, 'wav');
    assert.equal(res1.engine, 'higgs-audio-v3');
    assert.ok(res1.durationSec > 1.2 && res1.speechEndMs > res1.speechStartMs);

    const calls = [];
    await synthesizeHiggsV3Segment({
      text: 'Клон голоса через SGLang fallback',
      outWavPath: path.join(tmpDir, 'clone.wav'),
      refAudioPath: 'C:\\voices\\ref.wav',
      refText: 'Образец голоса',
      fetchImpl: async (url, init = {}) => {
        calls.push({ url: String(url), body: JSON.parse(init.body) });
        if (String(url).endsWith('/v1/higgs/voice-clone')) {
          return new Response('no studio route', { status: 404 });
        }
        return new Response(wavBytes, { status: 200 });
      },
    });
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.endsWith('/v1/higgs/voice-clone'));
    assert.equal(calls[0].body.reference_audio_path, 'C:\\voices\\ref.wav');
    assert.ok(calls[1].url.endsWith('/v1/audio/speech'));
    assert.equal(calls[1].body.references[0].audio_path, 'C:\\voices\\ref.wav');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('synthesizeHiggsRussianVoiceover caches segments on disk and rejects traversal segment IDs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'higgs-cache-'));
  const wavBytes = makeTestPcm16Wav(1.2);
  try {
    let networkCalls = 0;
    const mockFetch = async () => {
      networkCalls++;
      return new Response(wavBytes, { status: 200 });
    };
    const segs = [
      { id: 's1', ttsText: '<|sfx:sigh|>Ах, первый сегмент.', displayText: 'Ах, первый сегмент.' },
      { id: 's2', ttsText: 'Второй сегмент с проверкой кэша.', displayText: 'Второй сегмент.' },
    ];

    const first = await synthesizeHiggsRussianVoiceover(segs, tmpDir, { fetchImpl: mockFetch });
    assert.equal(networkCalls, 2);
    assert.equal(first.every((r) => r.cached === false && r.engine === 'higgs-audio-v3'), true);

    const second = await synthesizeHiggsRussianVoiceover(segs, tmpDir, { fetchImpl: mockFetch });
    assert.equal(networkCalls, 2, 'Second call must hit disk cache');
    assert.equal(second.every((r) => r.cached === true), true);

    await assert.rejects(
      synthesizeHiggsRussianVoiceover([{ id: '../evil', ttsText: 'bad' }], tmpDir, { fetchImpl: mockFetch }),
      /Invalid voiceover segment id/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gemini-media-engine and showcase-8m-audio route to local Higgs Audio v3 and gracefully fall back when down', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'higgs-routing-'));
  const wavBytes = makeTestPcm16Wav(2.4);
  try {
    let speechHits = 0;
    const mockHiggsFetch = async (url) => {
      if (String(url).endsWith('/health')) return new Response('{"status":"ok"}', { status: 200 });
      if (String(url).endsWith('/v1/audio/speech')) {
        speechHits++;
        return new Response(wavBytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const segs = [
      { id: 'hook', ttsText: '<|sfx:sigh|>Устал от лимитов облачного синтеза?' },
      { id: 'proof', ttsText: 'Локальный движок озвучит весь ролик без квот.' },
    ];

    const studio = await synthesizeStudioRussianVoiceover(segs, path.join(tmpDir, 'studio'), {
      apiKey: null,
      enableLocalHiggs: true,
      fetchImpl: mockHiggsFetch,
    });
    assert.equal(studio.length, 2);
    assert.equal(studio[0].engine, 'higgs-audio-v3');

    const mono = await synthesizeSingleTakeRussianMonologue(segs, path.join(tmpDir, 'mono'), {
      apiKey: null,
      enableLocalHiggs: true,
      fetchImpl: mockHiggsFetch,
    });
    assert.equal(mono.length, 2);
    assert.equal(mono.every((m) => m.singleTake === true && m.engine === 'higgs-audio-v3'), true);
    assert.ok(mono[0].words.length >= 1 && mono[1].words.length >= 1);

    const showcase = await synthesizeAllShowcaseVoices(path.join(tmpDir, 'showcase'), {
      apiKey: null,
      enableLocalHiggs: true,
      fetchImpl: mockHiggsFetch,
      scenes: segs,
    });
    assert.equal(showcase.engine, 'higgs-audio-v3');
    assert.equal(showcase.segments.length, 2);
    assert.equal(speechHits, 5);

    // Explicit provider: "higgs" must throw if server returns 500 instead of silently falling back
    await assert.rejects(
      synthesizeAllShowcaseVoices(path.join(tmpDir, 'strict'), {
        provider: 'higgs',
        enableLocalHiggs: true,
        scenes: segs,
        fetchImpl: async () => new Response('boom', { status: 500 }),
      }),
      /Higgs TTS request failed \(500\)/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('synthesizeHiggsRussianVoiceover emits sanitized onProgress events without leaking API keys', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'higgs-progress-'));
  const wavBytes = makeTestPcm16Wav(1.1);
  try {
    const events = [];
    await synthesizeHiggsRussianVoiceover(
      [{ id: 'seg-1', ttsText: 'Проверка прогресса.' }],
      tmpDir,
      {
        higgsApiKey: 'super-secret-token-xyz',
        fetchImpl: async () => new Response(wavBytes, { status: 200 }),
        onProgress: (ev) => events.push(ev),
      }
    );
    assert.equal(events.length, 1);
    assert.deepEqual(Object.keys(events[0]).sort(), ['durationSec', 'id', 'index', 'total']);
    assert.equal(events[0].id, 'seg-1');
    assert.equal(events[0].index, 1);
    assert.equal(events[0].total, 1);
    assert.equal(JSON.stringify(events).includes('super-secret-token-xyz'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-639 & AUD-720: resolveHiggsTtsConfig ignores null/empty/boolean options and env strings', () => {
  const prevTimeout = process.env.HIGGS_TTS_TIMEOUT_MS;
  process.env.HIGGS_TTS_TIMEOUT_MS = '';
  try {
    const cfg = resolveHiggsTtsConfig({
      timeoutMs: null,
      temperature: '',
      topP: null,
      topK: false,
      maxTokens: '',
      seed: null,
    });
    assert.equal(cfg.timeoutMs, 240000);
    assert.equal(cfg.temperature, 0.85);
    assert.equal(cfg.topP, 0.95);
    assert.equal(cfg.topK, 50);
    assert.equal(cfg.maxTokens, 1024);
    assert.equal(cfg.seed, null);

    const custom = resolveHiggsTtsConfig({ timeoutMs: 45000, seed: 42, maxTokens: 512 });
    assert.equal(custom.timeoutMs, 45000);
    assert.equal(custom.seed, 42);
    assert.equal(custom.maxTokens, 512);
  } finally {
    if (prevTimeout === undefined) delete process.env.HIGGS_TTS_TIMEOUT_MS;
    else process.env.HIGGS_TTS_TIMEOUT_MS = prevTimeout;
  }
});

test('AUD-640 & AUD-718: isHiggsTtsServerAvailable requires 2xx, checks loaded!==false, and falls back to Bearer /v1/models on 401/403/404', async () => {
  assert.equal(await isHiggsTtsServerAvailable({
    fetchImpl: async () => new Response(JSON.stringify({ status: 'loading', loaded: false }), { status: 200 }),
  }), false);

  assert.equal(await isHiggsTtsServerAvailable({
    fetchImpl: async () => new Response('not found', { status: 404 }),
  }), false);

  let seenAuth = '';
  const okAfter401 = await isHiggsTtsServerAvailable({
    higgsApiKey: 'secret-tok',
    fetchImpl: async (url, init = {}) => {
      if (String(url).endsWith('/health')) return new Response('unauthorized', { status: 401 });
      if (String(url).endsWith('/v1/models')) {
        seenAuth = init.headers?.Authorization || '';
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      return new Response('err', { status: 500 });
    },
  });
  assert.equal(okAfter401, true);
  assert.equal(seenAuth, 'Bearer secret-tok');

  const badModels = await isHiggsTtsServerAvailable({
    fetchImpl: async (url) => {
      if (String(url).endsWith('/health')) return new Response('forbidden', { status: 403 });
      return new Response('forbidden', { status: 403 });
    },
  });
  assert.equal(badModels, false);
});

test('AUD-743: streaming 0xFFFFFFFF, truncated, odd-byte, and malformed-fmt WAV payloads fall through to ffmpeg', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'higgs-aud743-'));
  const validWav = makeTestPcm16Wav(0.5);
  try {
    const buildStreamingWav = () => {
      const b = Buffer.from(validWav);
      b.writeUInt32LE(0xffffffff, 40); // streaming data chunk size
      return b;
    };
    const buildTruncatedWav = () => {
      // Header declares 48000 data bytes, but buffer only has 100 data bytes
      const b = Buffer.alloc(44 + 100);
      validWav.copy(b, 0, 0, 44 + 100);
      b.writeUInt32LE(48000, 40);
      return b;
    };
    const buildOddDataWav = () => {
      const b = Buffer.alloc(45);
      validWav.copy(b, 0, 0, 45);
      b.writeUInt32LE(1, 40);
      return b;
    };
    const buildShortFmtWav = () => {
      const b = Buffer.from(validWav);
      b.writeUInt32LE(8, 16); // fmt chunk sz < 16
      return b;
    };

    const cases = [
      ['streaming.wav', buildStreamingWav()],
      ['truncated.wav', buildTruncatedWav()],
      ['odd.wav', buildOddDataWav()],
      ['short-fmt.wav', buildShortFmtWav()],
    ];

    for (const [name, badBuf] of cases) {
      let ffmpegCalls = 0;
      const res = await synthesizeHiggsV3Segment({
        text: 'Проверка целостности WAV',
        outWavPath: path.join(tmpDir, name),
        fetchImpl: async () => new Response(badBuf, { status: 200 }),
        execFileSyncImpl: (cmd, args) => {
          if (cmd === 'ffmpeg') {
            ffmpegCalls++;
            fs.writeFileSync(args[args.length - 1], validWav);
          }
          return '';
        },
      });
      assert.equal(ffmpegCalls, 1, `${name} must not bypass ffmpeg normalization`);
      assert.ok(res.durationSec > 0.4);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-744: 0-duration output throws and unlinks file, ffprobe uses abs path and isolated timeout, and 44-byte WAV misses cache', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'higgs-aud744-'));
  const validWav = makeTestPcm16Wav(0.6);
  const emptyHeaderOnlyWav = makeTestPcm16Wav(0);
  assert.equal(emptyHeaderOnlyWav.length, 44);
  try {
    // 1. 0-duration output must unlink absOutWav and throw so auto-fallback triggers
    const outZero = path.join(tmpDir, 'zero.wav');
    const probeCalls = [];
    await assert.rejects(
      () => synthesizeHiggsV3Segment({
        text: 'Пустой ответ сервера',
        outWavPath: outZero,
        timeoutMs: 240000,
        fetchImpl: async () => new Response(emptyHeaderOnlyWav, { status: 200 }),
        execFileSyncImpl: (cmd, args, opts) => {
          if (cmd === 'ffmpeg') {
            fs.writeFileSync(args[args.length - 1], emptyHeaderOnlyWav);
            return '';
          }
          if (cmd === 'ffprobe') {
            probeCalls.push({ args, opts });
            return '0\n';
          }
          return '';
        },
      }),
      /empty or undecodable audio/i
    );
    assert.equal(fs.existsSync(outZero), false, '0-duration output file must be unlinked on failure');
    assert.equal(probeCalls.length, 1, 'ffprobe fallback should run once');
    assert.equal(probeCalls[0].args[probeCalls[0].args.length - 1], path.resolve(outZero), 'ffprobe must receive resolved absolute path');
    assert.equal(probeCalls[0].opts?.timeout, 10000, 'ffprobe must not inherit Higgs 240000ms timeoutMs');

    // 2. Explicit ffprobeTimeoutMs is honored when provided
    const outProbeOk = path.join(tmpDir, 'probe-ok.wav');
    const customProbeCalls = [];
    const okRes = await synthesizeHiggsV3Segment({
      text: 'Тест ffprobeTimeoutMs',
      outWavPath: outProbeOk,
      timeoutMs: 240000,
      ffprobeTimeoutMs: 4321,
      fetchImpl: async () => new Response(emptyHeaderOnlyWav, { status: 200 }),
      execFileSyncImpl: (cmd, args, opts) => {
        if (cmd === 'ffmpeg') {
          fs.writeFileSync(args[args.length - 1], emptyHeaderOnlyWav);
          return '';
        }
        if (cmd === 'ffprobe') {
          customProbeCalls.push({ args, opts });
          return '0.75\n';
        }
        return '';
      },
    });
    assert.equal(okRes.durationSec, 0.75);
    assert.equal(customProbeCalls[0].opts?.timeout, 4321);

    // 3. Cache must reject a 44-byte header-only WAV (requires size > 44)
    let fetchCount = 0;
    const mockFetch = async () => {
      fetchCount++;
      return new Response(validWav, { status: 200 });
    };
    const first = await synthesizeHiggsRussianVoiceover(
      [{ id: 'c1', ttsText: 'Проверка кэша сорок четыре байта.' }],
      tmpDir,
      { fetchImpl: mockFetch, quiet: true }
    );
    assert.equal(fetchCount, 1);
    assert.equal(first[0].cached, false);

    fs.writeFileSync(first[0].audioPath, emptyHeaderOnlyWav);
    assert.equal(fs.statSync(first[0].audioPath).size, 44);
    const second = await synthesizeHiggsRussianVoiceover(
      [{ id: 'c1', ttsText: 'Проверка кэша сорок четыре байта.' }],
      tmpDir,
      { fetchImpl: mockFetch, quiet: true }
    );
    assert.equal(fetchCount, 2, '44-byte empty WAV must NOT be treated as a cache hit');
    assert.equal(second[0].cached, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

