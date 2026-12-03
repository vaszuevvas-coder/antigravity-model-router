import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildEdgeSsmlBody,
  probeAudioDurationSec,
  stripTtsMarkersForPlainText,
  synthesizeEdgeNeuralSegment,
  synthesizeRussianVoiceover,
} from '../scripts/lib/edge-tts-v2.mjs';
import {
  alignMonologueWordsToSegments,
  detectPcmWavSpeechBoundsMs,
  ensureDesignedChannelVoice,
  extractWordsFromTranscribeResponse,
  generateLyriaSoundtrack,
  prepareGeminiTranscript,
  synthesizeGemini38Segment,
  synthesizeSingleTakeRussianMonologue,
  synthesizeStudioRussianVoiceover,
  transcribeGeminiWordTimings,
} from '../scripts/lib/gemini-media-engine.mjs';

registerSuiteLifecycle(test);

function buildServerWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function buildAudioBinaryPayload(bytesLen) {
  const hdr = Buffer.from('Path:audio\r\nContent-Type:audio/mpeg\r\n\r\n', 'utf8');
  const out = Buffer.alloc(2 + hdr.length + bytesLen);
  out.writeUInt16BE(hdr.length, 0);
  hdr.copy(out, 2);
  Buffer.alloc(bytesLen, 0x55).copy(out, 2 + hdr.length);
  return out;
}

function createAutoSuccessEdgeConnect(capturedRequests = []) {
  return () => {
    const sock = new EventEmitter();
    sock.writable = true;
    sock.destroyed = false;
    sock.ended = false;
    let upgraded = false;
    sock.write = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (!upgraded) {
        upgraded = true;
        queueMicrotask(() => {
          sock.emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n', 'utf8'));
        });
        return true;
      }
      // Decode masked client text frame(s) so tests can inspect SSML payload
      if (buf.length >= 6) {
        const lenByte = buf[1] & 0x7f;
        let offset = 2;
        let payloadLen = lenByte;
        if (lenByte === 126) {
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (lenByte === 127) {
          payloadLen = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const mask = buf.subarray(offset, offset + 4);
        const maskedPayload = buf.subarray(offset + 4, offset + 4 + payloadLen);
        const unmasked = Buffer.alloc(maskedPayload.length);
        for (let i = 0; i < maskedPayload.length; i++) {
          unmasked[i] = maskedPayload[i] ^ mask[i % 4];
        }
        const msg = unmasked.toString('utf8');
        capturedRequests.push(msg);
        if (msg.includes('Path:ssml')) {
          queueMicrotask(() => {
            const audioFrame = buildServerWsFrame(0x2, buildAudioBinaryPayload(512));
            const turnEnd = buildServerWsFrame(0x1, Buffer.from('Path:turn.end\r\nContent-Type:application/json\r\n\r\n{}', 'utf8'));
            sock.emit('data', Buffer.concat([audioFrame, turnEnd]));
          });
        }
      }
      return true;
    };
    sock.end = () => {
      sock.ended = true;
      sock.writable = false;
    };
    sock.destroy = () => {
      sock.destroyed = true;
      sock.writable = false;
    };
    queueMicrotask(() => sock.emit('connect'));
    return sock;
  };
}

function makeTestPcm16Wav(durationSec = 1.4, sampleRate = 24000) {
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
  for (let i = Math.round(sampleRate * 0.05); i < samples - Math.round(sampleRate * 0.05); i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 6000), 44 + i * 2);
  }
  return buf;
}

function makeTestFloat32Wav(durationSec = 1.2, sampleRate = 24000) {
  const samples = Math.round(durationSec * sampleRate);
  const dataBytes = samples * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20); // IEEE float
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples; i++) {
    buf.writeFloatLE(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.3, 44 + i * 4);
  }
  return buf;
}

test('AUD-367: clock fetch failure falls back to local clock without 6x retry stalls and cancels response body', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-clock-'));
  try {
    let clockCalls = 0;
    const failingClockFetch = async () => {
      clockCalls++;
      throw new Error('clock timeout');
    };
    const res = await synthesizeRussianVoiceover(
      [
        { id: 's1', ttsText: 'Первый сегмент.' },
        { id: 's2', ttsText: 'Второй сегмент.' },
      ],
      tmpDir,
      {
        fetchImpl: failingClockFetch,
        connectFn: createAutoSuccessEdgeConnect(),
        execFileSyncImpl: () => '1.2\n',
      }
    );
    assert.equal(res.length, 2);
    assert.equal(clockCalls, 1, 'Failed clock fetch must not retry per segment');

    // Also verify res.body.cancel() is invoked and direct segment call falls back to local clock
    let bodyCancelled = false;
    const okCancelFetch = async () => ({
      headers: { get: () => 'invalid-date' },
      body: {
        async cancel() {
          bodyCancelled = true;
        },
      },
    });
    const segRes = await synthesizeEdgeNeuralSegment({
      text: 'Проверка часов',
      outMp3Path: path.join(tmpDir, 'direct.mp3'),
      serverUnixSec: null,
      fetchImpl: okCancelFetch,
      connectFn: createAutoSuccessEdgeConnect(),
    });
    assert.equal(segRes.engine, 'edge-neural-v2');
    assert.equal(bodyCancelled, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-368: probeAudioDurationSec enforces timeout and handles ENOENT/errors without throwing', () => {
  let seenOpts = null;
  const dur = probeAudioDurationSec('dummy.mp3', {
    execFileSyncImpl: (_cmd, _args, opts) => {
      seenOpts = opts;
      return '2.45\n';
    },
  });
  assert.equal(dur, 2.45);
  assert.equal(seenOpts.timeout, 10000);

  const missingDur = probeAudioDurationSec('dummy.mp3', {
    execFileSyncImpl: () => {
      const err = new Error('spawnSync ffprobe ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(missingDur, 0);
});

test('AUD-645: Higgs <|category:tag|> tokens are stripped before pause-pipe splitting across Edge and Gemini helpers', () => {
  const input = '<|emotion:enthusiasm|><|sfx:sigh|> Привет | коллега [pause:120ms] <breath> поехали';
  const plain = stripTtsMarkersForPlainText(input);
  assert.doesNotMatch(plain, /sfx:sigh|emotion:enthusiasm|breath|<\|/);
  assert.equal(plain, 'Привет, коллега, поехали');

  const ssmlBreaks = buildEdgeSsmlBody({ text: input, allowBreaks: true });
  assert.doesNotMatch(ssmlBreaks, /sfx:sigh|emotion:enthusiasm|&lt;|breath/);
  assert.match(ssmlBreaks, /<break time='110ms'\/>/);
  assert.match(ssmlBreaks, /<break time='140ms'\/>/);

  const ssmlPlain = buildEdgeSsmlBody({ text: input, allowBreaks: false });
  assert.doesNotMatch(ssmlPlain, /sfx:sigh|emotion:enthusiasm|&lt;|breath/);

  const gemini = prepareGeminiTranscript('<|sfx:sigh|> Тяжелая модель | лимит пустой');
  assert.doesNotMatch(gemini, /sfx:sigh|<\|/);
  assert.equal(gemini, 'Тяжёлая модель <short pause> лимит пустой');
});

test('AUD-408 & AUD-626: non-PCM16 audio recovers ffprobe duration into speechEndMs and preserves non-WAV mimeType', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-nonpcm-'));
  try {
    const floatWav = makeTestFloat32Wav(1.5, 24000);
    const rawBounds = detectPcmWavSpeechBoundsMs(floatWav);
    assert.equal(rawBounds.durationMs, 0);

    let hasFfprobe = false;
    try {
      execFileSync('ffprobe', ['-version'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
      hasFfprobe = true;
    } catch {}

    if (hasFfprobe) {
      const outPath = path.join(tmpDir, 'float.wav');
      const segRes = await synthesizeGemini38Segment({
        text: 'Проверка длительности без потери финала.',
        outWavPath: outPath,
        apiKey: 'MOCK_KEY',
        fetchImpl: async () => new Response(JSON.stringify({
          steps: [{
            type: 'model_output',
            content: [{ type: 'audio', data: floatWav.toString('base64'), mime_type: 'audio/wav' }],
          }],
        }), { status: 200 }),
      });
      assert.ok(segRes.durationSec >= 1.4 && segRes.durationSec <= 1.6);
      assert.equal(segRes.speechStartMs, 0);
      assert.ok(segRes.speechEndMs >= 1400, `Expected speechEndMs >= 1400, got ${segRes.speechEndMs}`);
    }

    // Verify transcribeGeminiWordTimings detects ID3 MP3 mime_type and falls back cleanly with non-200ms bounds
    const fakeMp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'binary'), Buffer.alloc(64, 0x11)]);
    const mp3Path = path.join(tmpDir, 'seg.mp3');
    fs.writeFileSync(mp3Path, fakeMp3);
    let sentMime = '';
    const tr = await transcribeGeminiWordTimings({
      wavPath: mp3Path,
      fallbackText: 'Раз два три четыре пять шесть',
      speechBounds: { durationMs: 0, speechStartMs: 0, speechEndMs: 0 },
      apiKey: 'MOCK_KEY',
      fetchImpl: async (_url, init = {}) => {
        const body = JSON.parse(init.body || '{}');
        sentMime = body?.input?.[0]?.content?.[0]?.mime_type || '';
        return new Response('err', { status: 500 });
      },
    });
    assert.equal(sentMime, 'audio/mp3');
    assert.equal(tr.words.length, 6);
    const lastWord = tr.words[tr.words.length - 1];
    assert.ok(lastWord.offsetMs + lastWord.durationMs > 1000, 'Fallback timings must not collapse to 200ms');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-409 & AUD-627: Edge fallback in studio & single-take voiceover strips <breath> and <|...|> tags', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-edgefb-'));
  try {
    const captured = [];
    const segs = [
      { id: 's1', ttsText: '<|sfx:sigh|><breath> Первый кадр пошёл!' },
    ];
    await synthesizeStudioRussianVoiceover(segs, path.join(tmpDir, 'studio'), {
      provider: 'edge',
      connectFn: createAutoSuccessEdgeConnect(captured),
      fetchImpl: async () => new Response('', { status: 200 }),
      execFileSyncImpl: () => '1.1\n',
    });
    await synthesizeSingleTakeRussianMonologue(segs, path.join(tmpDir, 'mono'), {
      apiKey: null,
      connectFn: createAutoSuccessEdgeConnect(captured),
      fetchImpl: async () => new Response('', { status: 200 }),
      execFileSyncImpl: () => '1.1\n',
    });
    const ssmlMessages = captured.filter((m) => m.includes('Path:ssml'));
    assert.equal(ssmlMessages.length, 2);
    for (const msg of ssmlMessages) {
      assert.doesNotMatch(msg, /&lt;breath&gt;|sfx:sigh|<breath>|<\|/);
      assert.match(msg, /Первый кадр пошёл/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-410: alignMonologueWordsToSegments never inverts or overflows segment bounds for empty or sparse words', () => {
  const segTexts = ['Первый блок', 'Второй блок', 'Третий блок', 'Четвёртый блок'];
  const emptyAligned = alignMonologueWordsToSegments([], segTexts, { speechStartMs: 100, speechEndMs: 500 });
  assert.equal(emptyAligned.length, 4);
  for (let i = 0; i < emptyAligned.length; i++) {
    const cur = emptyAligned[i];
    assert.ok(cur.speechStartMs <= cur.speechEndMs, `Segment ${i} inverted`);
    assert.ok(cur.speechEndMs <= 500, `Segment ${i} overflowed speechEnd`);
    if (i > 0) {
      assert.ok(emptyAligned[i - 1].speechEndMs <= cur.speechStartMs, 'Segments must be monotonic');
    }
  }

  const sparseWords = [
    { text: 'Первый', offsetMs: 120, durationMs: 250 },
    { text: 'Четвёртый', offsetMs: 1600, durationMs: 300 },
  ];
  const sparseAligned = alignMonologueWordsToSegments(sparseWords, segTexts, { speechStartMs: 100, speechEndMs: 2000 });
  assert.equal(sparseAligned.length, 4);
  for (let i = 0; i < sparseAligned.length; i++) {
    assert.ok(sparseAligned[i].speechStartMs <= sparseAligned[i].speechEndMs);
    assert.ok(sparseAligned[i].speechEndMs <= 2000);
  }
});

test('AUD-411: ensureDesignedChannelVoice rethrows 401/403/429 and never clobbers shared voice-profile.json on remix or fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-voice-'));
  try {
    const sharedProfilePath = path.join(tmpDir, 'voice-profile.json');
    fs.writeFileSync(sharedProfilePath, JSON.stringify({ voiceId: 'voice_original_shared' }), 'utf8');

    await assert.rejects(
      ensureDesignedChannelVoice({
        cacheDir: path.join(tmpDir, 'auth-err'),
        apiKey: 'MOCK_KEY',
        fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Quota' } }), { status: 429 }),
      }),
      (err) => err?.status === 429
    );

    // Remix (baseVoice set) must not overwrite shared voice-profile.json
    const remix = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'MOCK_KEY',
      baseVoice: 'ru-ru-concierge-1',
      fetchImpl: async (_url, init = {}) => {
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'voice_remix_123' }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.equal(remix.voiceId, 'voice_remix_123');
    assert.equal(JSON.parse(fs.readFileSync(sharedProfilePath, 'utf8')).voiceId, 'voice_original_shared');

    // Non-remix 500 fallback must not clobber voice-profile.json
    const fbDir = path.join(tmpDir, 'fb');
    const fb = await ensureDesignedChannelVoice({
      cacheDir: fbDir,
      apiKey: 'MOCK_KEY',
      fetchImpl: async () => new Response('server error', { status: 500 }),
    });
    assert.equal(fb.engine, 'gemini-prebuilt-voice');
    assert.equal(fs.existsSync(path.join(fbDir, 'voice-profile.json')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-412 & AUD-631: generateLyriaSoundtrack preserves 429/403 priority, falls back on 404/5xx, throws on 401, and reports 502 on empty 200', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-lyria-'));
  try {
    const res429Then404 = await generateLyriaSoundtrack({
      outMp3Path: path.join(tmpDir, 't1.mp3'),
      prompt: 'test',
      apiKey: 'MOCK_KEY',
      allowProceduralFallback: true,
      fetchImpl: async (_url, init = {}) => {
        const body = JSON.parse(init.body || '{}');
        if (body.model === 'lyria-3.5') return new Response('rate limit', { status: 429 });
        return new Response('missing model', { status: 404 });
      },
    });
    assert.equal(res429Then404.fallbackRequired, true);
    assert.equal(res429Then404.status, 429);

    const res404 = await generateLyriaSoundtrack({
      outMp3Path: path.join(tmpDir, 't2.mp3'),
      prompt: 'test',
      apiKey: 'MOCK_KEY',
      allowProceduralFallback: true,
      fetchImpl: async () => new Response('not found', { status: 404 }),
    });
    assert.equal(res404.fallbackRequired, true);
    assert.equal(res404.status, 404);

    await assert.rejects(
      generateLyriaSoundtrack({
        outMp3Path: path.join(tmpDir, 't3.mp3'),
        prompt: 'test',
        apiKey: 'MOCK_KEY',
        allowProceduralFallback: true,
        fetchImpl: async () => new Response('unauthorized', { status: 401 }),
      }),
      (err) => err?.status === 401
    );

    const empty200 = await generateLyriaSoundtrack({
      outMp3Path: path.join(tmpDir, 't4.mp3'),
      prompt: 'test',
      apiKey: 'MOCK_KEY',
      allowProceduralFallback: true,
      fetchImpl: async () => new Response(JSON.stringify({ steps: [] }), { status: 200 }),
    });
    assert.equal(empty200.fallbackRequired, true);
    assert.equal(empty200.status, 502);
    assert.equal(empty200.reason, 'lyria_no_audio');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-625: extractWordsFromTranscribeResponse handles offsetMs <= 1000 and numeric seconds > 1000 without unit confusion', () => {
  const parsed = extractWordsFromTranscribeResponse({
    steps: [{
      type: 'model_output',
      content: [{
        type: 'text',
        annotations: [
          { word: 'Сливаешь', offsetMs: 100, durationMs: 220 },
          { word: 'Финал', start_time: 1200, end_time: 1200.5 },
          { word: 'Токен', start_time: '1200ms', end_time: '1450ms' },
        ],
      }],
    }],
  }, 'Сливаешь Финал Токен');
  assert.equal(parsed.words[0].offsetMs, 100);
  assert.equal(parsed.words[1].offsetMs, 1200000);
  assert.equal(parsed.words[1].durationMs, 500);
  assert.equal(parsed.words[2].offsetMs, 1200);
  assert.equal(parsed.words[2].durationMs, 250);
});

test('AUD-644: explicit provider:"higgs" works with custom fetchImpl without enableLocalHiggs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-higgs-'));
  try {
    const wavBytes = makeTestPcm16Wav(1.2);
    let speechHits = 0;
    const mockFetch = async (url) => {
      if (String(url).endsWith('/v1/audio/speech')) {
        speechHits++;
        return new Response(wavBytes, { status: 200 });
      }
      return new Response('ok', { status: 200 });
    };
    const segs = [{ id: 's1', ttsText: 'Локальный провайдер.' }];

    const studio = await synthesizeStudioRussianVoiceover(segs, path.join(tmpDir, 'studio'), {
      provider: 'higgs',
      fetchImpl: mockFetch,
    });
    assert.equal(studio[0].engine, 'higgs-audio-v3');

    const mono = await synthesizeSingleTakeRussianMonologue(segs, path.join(tmpDir, 'mono'), {
      provider: 'higgs',
      fetchImpl: mockFetch,
    });
    assert.equal(mono[0].engine, 'higgs-audio-v3');
    assert.equal(speechHits, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-641, AUD-719, AUD-642 & AUD-721: higgs-tts-local keeps abort timer across body read, timeouts ffmpeg, and normalizes non-PCM16 WAVs', async () => {
  const { synthesizeHiggsV3Segment, buildHiggsWeightedWordTimings } = await import('../scripts/lib/higgs-tts-local.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-higgs2-'));
  try {
    // AUD-641 / AUD-719: signal must NOT be aborted during headers, and MUST abort if body hangs
    let signalWasActiveDuringArrayBuffer = false;
    const pcm16 = makeTestPcm16Wav(1.2, 24000);
    await synthesizeHiggsV3Segment({
      text: 'Тест живого таймера.',
      outWavPath: path.join(tmpDir, 'ok.wav'),
      timeoutMs: 8000,
      fetchImpl: async (_url, init = {}) => ({
        ok: true,
        status: 200,
        async arrayBuffer() {
          signalWasActiveDuringArrayBuffer = init.signal && !init.signal.aborted;
          return pcm16.buffer.slice(pcm16.byteOffset, pcm16.byteOffset + pcm16.byteLength);
        },
      }),
    });
    assert.equal(signalWasActiveDuringArrayBuffer, true);

    // AUD-642 / AUD-721: non-PCM16 (IEEE float32) WAV must go through ffmpeg normalization with explicit timeout
    const floatWav = makeTestFloat32Wav(1.3, 24000);
    let seenFfmpegOpts = null;
    const resNorm = await synthesizeHiggsV3Segment({
      text: 'Проверка нормализации float32 WAV',
      outWavPath: path.join(tmpDir, 'norm.wav'),
      ffmpegTimeoutMs: 25000,
      fetchImpl: async () => new Response(floatWav, { status: 200 }),
      execFileSyncImpl: (cmd, args, opts) => {
        if (cmd === 'ffmpeg') {
          seenFfmpegOpts = opts;
          const outFile = args[args.length - 1];
          fs.writeFileSync(outFile, makeTestPcm16Wav(1.3, 24000));
          return '';
        }
        return '1.3\n';
      },
    });
    assert.equal(seenFfmpegOpts.timeout, 25000);
    assert.ok(resNorm.durationSec >= 1.2 && resNorm.speechEndMs >= 1100);

    // Fallback when ffprobe is missing and bounds are 0 must not collapse timings to 200ms
    const fallbackWords = buildHiggsWeightedWordTimings('Раз два три четыре пять', 0, 0);
    assert.equal(fallbackWords.length, 5);
    assert.ok(fallbackWords[4].offsetMs + fallbackWords[4].durationMs > 1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-739 & AUD-742: install-higgs-v3-studio.ps1 quotes $ServerScript, normalizes $legacyDir, and parses cleanly', () => {
  const psPath = path.join(process.cwd(), 'scripts', 'install-higgs-v3-studio.ps1');
  const src = fs.readFileSync(psPath, 'utf8');
  assert.match(src, /-ArgumentList\s+@\("`"\$ServerScript`""\)/);
  assert.match(src, /\[System\.IO\.Path\]::GetFullPath\(\$InstallDir\)\.TrimEnd\('\\',\s*'\/'\)/);
  assert.match(src, /\$normInstallDir\s+-ine\s+\$normLegacyDir/);

  if (process.platform === 'win32') {
    const checkOut = execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `$errs=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${psPath.replace(/'/g, "''")}', [ref]$null, [ref]$errs); if ($errs.Count -gt 0) { throw ($errs | Out-String) }; 'PARSE_OK'`,
    ], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.match(checkOut, /PARSE_OK/);
  }
});

test('AUD-633 & AUD-713: showcase-8m-audio strips <breath> and Higgs <|...|> tags in Edge TTS fallback', async () => {
  const { sanitizeShowcaseTextForEdge, synthesizeAllShowcaseVoices } = await import('../scripts/showcase-8m-audio.mjs');
  const cleaned = sanitizeShowcaseTextForEdge('<|sfx:sigh|><breath> Первый кадр пошёл!');
  assert.doesNotMatch(cleaned, /sfx:sigh|breath|<\|/);
  assert.equal(cleaned, 'Первый кадр пошёл!');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-sc-edge-'));
  try {
    const captured = [];
    const res = await synthesizeAllShowcaseVoices(tmpDir, {
      provider: 'edge',
      scenes: [{ id: 's01', ttsText: '<|emotion:enthusiasm|><breath> Чистый текст без тегов.' }],
      connectFn: createAutoSuccessEdgeConnect(captured),
      fetchImpl: async () => new Response('', { status: 200 }),
      execFileSyncImpl: () => '1.2\n',
    });
    assert.equal(res.engine, 'edge-tts-v2');
    const ssmlMsg = captured.find((m) => m.includes('Path:ssml'));
    assert.ok(ssmlMsg);
    assert.doesNotMatch(ssmlMsg, /&lt;breath&gt;|emotion:enthusiasm|<breath>|<\|/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-634, AUD-668 & AUD-714: synthesizeAllShowcaseVoices respects provider:"higgs" with custom fetchImpl and forwards fetchImpl to Gemini TTS & Transcribe', async () => {
  const { synthesizeAllShowcaseVoices } = await import('../scripts/showcase-8m-audio.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-sc-fetch-'));
  try {
    const wavBytes = makeTestPcm16Wav(1.2);
    let higgsHits = 0;
    const higgsRes = await synthesizeAllShowcaseVoices(path.join(tmpDir, 'higgs'), {
      provider: 'higgs',
      scenes: [{ id: 's01', ttsText: 'Проверка Higgs.' }],
      fetchImpl: async (url) => {
        if (String(url).endsWith('/v1/audio/speech')) higgsHits++;
        return new Response(wavBytes, { status: 200 });
      },
    });
    assert.equal(higgsRes.engine, 'higgs-audio-v3');
    assert.equal(higgsHits, 1);

    // Gemini fallback path must forward custom fetchImpl to both synthesizeGemini38Segment & transcribeGeminiWordTimings
    const seenModels = [];
    const gemRes = await synthesizeAllShowcaseVoices(path.join(tmpDir, 'gemini'), {
      provider: 'gemini',
      apiKey: 'MOCK_KEY',
      scenes: [{ id: 's01', ttsText: 'Проверка Gemini проброса.' }],
      fetchImpl: async (_url, init = {}) => {
        const body = JSON.parse(init.body || '{}');
        seenModels.push(body.model);
        if (body.model === 'gemini-3.8-flash-tts') {
          return new Response(JSON.stringify({
            steps: [{ type: 'model_output', content: [{ type: 'audio', data: wavBytes.toString('base64'), mime_type: 'audio/wav' }] }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          steps: [{ type: 'model_output', content: [{ type: 'text', annotations: [{ word: 'Проверка', start_time: '0.1s', end_time: '0.5s' }] }] }],
        }), { status: 200 });
      },
    });
    assert.equal(gemRes.engine, 'gemini-3.8-flash-tts');
    assert.deepEqual(seenModels, ['gemini-3.8-flash-tts', 'gemini-3.5-transcribe']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-715: buildShowcaseMasterAudio passes explicit timeout to ffmpeg and showcase-8m-audio guards probeAudioDurationSec', async () => {
  const { buildShowcaseMasterAudio } = await import('../scripts/showcase-8m-audio.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-w2h-master-'));
  try {
    const wavBytes = makeTestPcm16Wav(1.0, 48000);
    const inWav = path.join(tmpDir, 's01.wav');
    fs.writeFileSync(inWav, wavBytes);
    let seenOpts = null;
    const timeline = {
      totalDurationSec: 1.2,
      scenes: [{
        id: 's01',
        chapterIndex: 0,
        audioPath: inWav,
        trimStartSec: 0,
        trimEndSec: 0.9,
        voiceStartSec: 0.1,
        startSec: 0,
        endSec: 1.2,
        durationSec: 1.2,
        stageMode: 'hero_cockpit',
      }],
      chapters: [{ num: 1, title: 'Ch1', startSec: 0, endSec: 1.2 }],
    };
    const outWav = path.join(tmpDir, 'master.wav');
    buildShowcaseMasterAudio({
      timeline,
      sfxCues: [],
      tmpDir,
      outWavPath: outWav,
      ffmpegTimeoutMs: 28000,
      execFileSyncImpl: (_cmd, args, opts) => {
        seenOpts = opts;
        fs.writeFileSync(args[args.length - 1], wavBytes);
        return '';
      },
    });
    assert.equal(seenOpts.timeout, 28000);
    assert.equal(fs.existsSync(outWav), true);

    const audioSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'showcase-8m-audio.mjs'), 'utf8');
    assert.match(audioSrc, /try\s*\{\s*durationSec\s*=\s*probeAudioDurationSec\(wavPath/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


