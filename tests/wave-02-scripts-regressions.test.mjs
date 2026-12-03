import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ensureDesignedChannelVoice,
  extractAudioFromInteractionResponse,
  generateLyriaSoundtrack,
  synthesizeGemini38Segment,
  synthesizeSingleTakeRussianMonologue,
  synthesizeStudioRussianVoiceover,
  transcribeGeminiWordTimings,
} from '../scripts/lib/gemini-media-engine.mjs';

registerSuiteLifecycle(test);

function makePcm16Mono24kWav(durationSec = 0.6, amplitude = 12000) {
  const sampleRate = 24000;
  const numSamples = Math.max(1, Math.round(durationSec * sampleRate));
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
    const val = Math.round(Math.sin((2 * Math.PI * 220 * i) / sampleRate) * amplitude);
    buf.writeInt16LE(val, 44 + i * 2);
  }
  return buf;
}

function makeTempDir(prefix = 'amr-wave02-scripts-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('AUD-560: extractAudioFromInteractionResponse omits hardcoded audio/wav so MIME sniffing and Lyria audio/mp3 fallback work', async () => {
  const mp3Buf = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(64, 0x11)]);
  const oggBuf = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(64, 0x22)]);
  const unknownBuf = Buffer.from('RAW_LYRIA_STREAM_BYTES_WITHOUT_HEADER_MAGIC_1234567890');

  const extractedStep = extractAudioFromInteractionResponse({
    steps: [{ type: 'model_output', content: [{ type: 'audio', data: mp3Buf.toString('base64') }] }],
  });
  assert.equal(extractedStep.mimeType, '');

  const extractedOutput = extractAudioFromInteractionResponse({
    output_audio: { data: oggBuf.toString('base64') },
  });
  assert.equal(extractedOutput.mimeType, '');

  const tmpDir = makeTempDir('amr-aud560-');
  try {
    const outAudioPath = path.join(tmpDir, 'tts.bin');
    const seg = await synthesizeGemini38Segment({
      text: 'Тест определения формата.',
      outWavPath: outAudioPath,
      apiKey: 'MOCK_KEY',
      fetchImpl: async () => new Response(JSON.stringify({
        steps: [{ type: 'model_output', content: [{ type: 'audio', data: mp3Buf.toString('base64') }] }],
      }), { status: 200 }),
    });
    assert.equal(seg.mimeType, 'audio/mp3');

    let transcribeMimeSent = '';
    await transcribeGeminiWordTimings({
      wavPath: outAudioPath,
      fallbackText: 'Тест определения формата.',
      mimeType: seg.mimeType,
      apiKey: 'MOCK_KEY',
      fetchImpl: async (_url, init = {}) => {
        const body = JSON.parse(init.body || '{}');
        transcribeMimeSent = body?.input?.[0]?.content?.[0]?.mime_type || '';
        return new Response(JSON.stringify({
          steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"words":[]}' }] }],
        }), { status: 200 });
      },
    });
    assert.equal(transcribeMimeSent, 'audio/mp3');

    const lyriaMp3Path = path.join(tmpDir, 'lyria-mp3.mp3');
    const lyriaMp3 = await generateLyriaSoundtrack({
      outMp3Path: lyriaMp3Path,
      apiKey: 'MOCK_KEY',
      fetchImpl: async () => new Response(JSON.stringify({
        output_audio: { data: unknownBuf.toString('base64') },
      }), { status: 200 }),
    });
    assert.equal(lyriaMp3.ok, true);
    assert.equal(lyriaMp3.mimeType, 'audio/mp3');

    const lyriaOggPath = path.join(tmpDir, 'lyria-ogg.ogg');
    const lyriaOgg = await generateLyriaSoundtrack({
      outMp3Path: lyriaOggPath,
      apiKey: 'MOCK_KEY',
      fetchImpl: async () => new Response(JSON.stringify({
        output_audio: { data: oggBuf.toString('base64') },
      }), { status: 200 }),
    });
    assert.equal(lyriaOgg.ok, true);
    assert.equal(lyriaOgg.mimeType, 'audio/ogg');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-561: ensureDesignedChannelVoice does not return stale cached voice when gender, prompt, or languageCode changes', async () => {
  const tmpDir = makeTempDir('amr-aud561-');
  try {
    let createdCount = 0;
    const validVoices = new Set();
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/voices') && init.method === 'POST') {
        createdCount++;
        const id = `voice_designed_${createdCount}`;
        validVoices.add(id);
        return new Response(JSON.stringify({ id }), { status: 200 });
      }
      const match = /\/voices\/([^/?]+)/.exec(u);
      if (match && validVoices.has(decodeURIComponent(match[1]))) {
        return new Response(JSON.stringify({ id: decodeURIComponent(match[1]) }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const first = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'MOCK_KEY',
      prompt: 'Male Russian baritone',
      languageCode: 'ru-RU',
      gender: 'male',
      fetchImpl,
    });
    assert.equal(first.voiceId, 'voice_designed_1');
    assert.equal(first.cached, false);

    // Exact same parameters hit cache
    const hit = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'MOCK_KEY',
      prompt: 'Male Russian baritone',
      languageCode: 'ru-RU',
      gender: 'male',
      fetchImpl,
    });
    assert.equal(hit.voiceId, 'voice_designed_1');
    assert.equal(hit.cached, true);

    // Changing gender alone must design a new voice
    const diffGender = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'MOCK_KEY',
      prompt: 'Male Russian baritone',
      languageCode: 'ru-RU',
      gender: 'female',
      fetchImpl,
    });
    assert.equal(diffGender.voiceId, 'voice_designed_2');
    assert.equal(diffGender.cached, false);

    // Changing prompt must NOT fall back to shared voice-profile.json
    const diffPrompt = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'MOCK_KEY',
      prompt: 'Energetic tech narrator',
      languageCode: 'ru-RU',
      gender: 'female',
      fetchImpl,
    });
    assert.equal(diffPrompt.voiceId, 'voice_designed_3');
    assert.equal(diffPrompt.cached, false);

    // Changing languageCode must NOT fall back to shared voice-profile.json
    const diffLang = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'MOCK_KEY',
      prompt: 'Energetic tech narrator',
      languageCode: 'en-US',
      gender: 'female',
      fetchImpl,
    });
    assert.equal(diffLang.voiceId, 'voice_designed_4');
    assert.equal(diffLang.cached, false);

    // Legacy voice-profile.json without profileHash/prompt/gender must NOT match a different request
    const legacyDir = path.join(tmpDir, 'legacy');
    fs.mkdirSync(legacyDir, { recursive: true });
    validVoices.add('voice_legacy_stale');
    fs.writeFileSync(
      path.join(legacyDir, 'voice-profile.json'),
      JSON.stringify({ voiceId: 'voice_legacy_stale', languageCode: 'ru-RU' }),
      'utf8'
    );
    const freshAfterLegacy = await ensureDesignedChannelVoice({
      cacheDir: legacyDir,
      apiKey: 'MOCK_KEY',
      prompt: 'Fresh prompt',
      languageCode: 'ru-RU',
      gender: 'male',
      fetchImpl,
    });
    assert.equal(freshAfterLegacy.voiceId, 'voice_designed_5');
    assert.equal(freshAfterLegacy.cached, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-562: Edge fallback options.voice does not leak into Higgs TTS config or override HIGGS_TTS_VOICE', async () => {
  const tmpDir = makeTempDir('amr-aud562-');
  const prevHiggsVoice = process.env.HIGGS_TTS_VOICE;
  process.env.HIGGS_TTS_VOICE = 'speaker:vasili';
  const wavBuf = makePcm16Mono24kWav(0.5);

  try {
    const capturedVoices = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', loaded: true }), { status: 200 });
      }
      if (u.endsWith('/v1/audio/speech')) {
        const body = JSON.parse(init.body || '{}');
        capturedVoices.push(body.voice);
        return new Response(wavBuf, { status: 200, headers: { 'content-type': 'audio/wav' } });
      }
      return new Response('not found', { status: 404 });
    };

    const segments = [
      { id: 's1', text: 'Первый сегмент проверки.' },
      { id: 's2', text: 'Второй сегмент проверки.' },
    ];

    const monoRes = await synthesizeSingleTakeRussianMonologue(segments, path.join(tmpDir, 'mono'), {
      provider: 'auto',
      enableLocalHiggs: true,
      voice: 'ru-RU-DmitryNeural',
      baseVoice: 'ru-ru-concierge-1',
      fetchImpl,
    });
    assert.equal(capturedVoices.at(-1), 'speaker:vasili');
    assert.equal(monoRes[0].voiceId, 'speaker:vasili');

    const studioRes = await synthesizeStudioRussianVoiceover(segments, path.join(tmpDir, 'studio'), {
      provider: 'auto',
      enableLocalHiggs: true,
      voice: 'ru-RU-DmitryNeural',
      fetchImpl,
    });
    assert.equal(capturedVoices.at(-1), 'speaker:vasili');
    assert.equal(studioRes[0].voiceId, 'speaker:vasili');

    // Explicit higgsVoice still overrides HIGGS_TTS_VOICE
    const explicitRes = await synthesizeSingleTakeRussianMonologue(segments, path.join(tmpDir, 'explicit'), {
      provider: 'auto',
      enableLocalHiggs: true,
      voice: 'ru-RU-DmitryNeural',
      higgsVoice: 'speaker:custom',
      fetchImpl,
    });
    assert.equal(capturedVoices.at(-1), 'speaker:custom');
    assert.equal(explicitRes[0].voiceId, 'speaker:custom');
  } finally {
    if (prevHiggsVoice === undefined) delete process.env.HIGGS_TTS_VOICE;
    else process.env.HIGGS_TTS_VOICE = prevHiggsVoice;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-563: cache keys include segment boundaries/IDs, ttsModel, and Higgs sampling params; displayText refreshes; refreshTts unlinks stale meta', async () => {
  const tmpDir = makeTempDir('amr-aud563-');
  const wavBuf = makePcm16Mono24kWav(0.6);

  try {
    // 1) Higgs monologue: boundaries, IDs, sampling params, displayText refresh, refreshTts unlink on failure
    let higgsCalls = 0;
    let failHiggsSpeech = false;
    const higgsFetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', loaded: true }), { status: 200 });
      }
      if (u.endsWith('/v1/audio/speech')) {
        higgsCalls++;
        if (failHiggsSpeech) {
          return new Response('backend boom', { status: 500 });
        }
        return new Response(wavBuf, { status: 200, headers: { 'content-type': 'audio/wav' } });
      }
      return new Response('not found', { status: 404 });
    };

    const higgsDir = path.join(tmpDir, 'higgs-mono');
    const segA = [
      { id: 'intro', displayText: 'Intro V1', ttsText: 'Один два' },
      { id: 'outro', displayText: 'Outro V1', ttsText: 'три четыре' },
    ];
    const h1 = await synthesizeSingleTakeRussianMonologue(segA, higgsDir, {
      provider: 'higgs',
      seed: 42,
      temperature: 0.7,
      fetchImpl: higgsFetch,
    });
    assert.equal(h1[0].cached, false);
    assert.equal(higgsCalls, 1);

    // Cache hit refreshes displayText
    const segAUpdatedDisplay = [
      { id: 'intro', displayText: 'Intro V2', ttsText: 'Один два' },
      { id: 'outro', displayText: 'Outro V2', ttsText: 'три четыре' },
    ];
    const h1Hit = await synthesizeSingleTakeRussianMonologue(segAUpdatedDisplay, higgsDir, {
      provider: 'higgs',
      seed: 42,
      temperature: 0.7,
      fetchImpl: higgsFetch,
    });
    assert.equal(h1Hit[0].cached, true);
    assert.equal(h1Hit[0].displayText, 'Intro V2');
    assert.equal(h1Hit[1].displayText, 'Outro V2');
    assert.equal(higgsCalls, 1);

    // Same fullTranscript ("Один два три четыре") & count, different boundary split -> cache miss
    const segRebalanced = [
      { id: 'intro', displayText: 'Intro', ttsText: 'Один' },
      { id: 'outro', displayText: 'Outro', ttsText: 'два три четыре' },
    ];
    const h2 = await synthesizeSingleTakeRussianMonologue(segRebalanced, higgsDir, {
      provider: 'higgs',
      seed: 42,
      temperature: 0.7,
      fetchImpl: higgsFetch,
    });
    assert.equal(h2[0].cached, false);
    assert.equal(higgsCalls, 2);

    // Renamed segment ID -> cache miss
    const segRenamed = [
      { id: 'hook', displayText: 'Intro V1', ttsText: 'Один два' },
      { id: 'outro', displayText: 'Outro V1', ttsText: 'три четыре' },
    ];
    const h3 = await synthesizeSingleTakeRussianMonologue(segRenamed, higgsDir, {
      provider: 'higgs',
      seed: 42,
      temperature: 0.7,
      fetchImpl: higgsFetch,
    });
    assert.equal(h3[0].cached, false);
    assert.equal(h3[0].id, 'hook');
    assert.equal(higgsCalls, 3);

    // Different seed -> cache miss
    const h4 = await synthesizeSingleTakeRussianMonologue(segA, higgsDir, {
      provider: 'higgs',
      seed: 99,
      temperature: 0.7,
      fetchImpl: higgsFetch,
    });
    assert.equal(h4[0].cached, false);
    assert.equal(higgsCalls, 4);

    // refreshTts: true fails -> must unlink stale metaPath so next non-refresh call re-synthesizes
    failHiggsSpeech = true;
    await assert.rejects(
      synthesizeSingleTakeRussianMonologue(segA, higgsDir, {
        provider: 'higgs',
        seed: 42,
        temperature: 0.7,
        refreshTts: true,
        fetchImpl: higgsFetch,
      })
    );
    failHiggsSpeech = false;
    const hAfterFailedRefresh = await synthesizeSingleTakeRussianMonologue(segA, higgsDir, {
      provider: 'higgs',
      seed: 42,
      temperature: 0.7,
      fetchImpl: higgsFetch,
    });
    assert.equal(hAfterFailedRefresh[0].cached, false);

    // 2) Gemini studio & monologue: ttsModel in cacheKey, segment boundary/ID in monologue cacheKey, refreshTts unlink
    let geminiTtsCalls = 0;
    let failGeminiTts = false;
    const geminiFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/interactions')) {
        const body = JSON.parse(init.body || '{}');
        if (body.model === 'gemini-3.5-transcribe') {
          return new Response(JSON.stringify({
            steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"words":[]}' }] }],
          }), { status: 200 });
        }
        geminiTtsCalls++;
        if (failGeminiTts) {
          return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500 });
        }
        return new Response(JSON.stringify({
          steps: [{ type: 'model_output', content: [{ type: 'audio', data: wavBuf.toString('base64'), mime_type: 'audio/wav' }] }],
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const studioDir = path.join(tmpDir, 'gemini-studio');
    const studioSeg = [{ id: 's1', displayText: 'Disp 1', ttsText: 'Привет мир' }];
    const gStudio1 = await synthesizeStudioRussianVoiceover(studioSeg, studioDir, {
      provider: 'gemini',
      apiKey: 'MOCK_KEY',
      voiceId: 'voice_fixed',
      ttsModel: 'gemini-3.8-flash-tts',
      fetchImpl: geminiFetch,
    });
    assert.equal(gStudio1[0].cached, false);
    assert.equal(geminiTtsCalls, 1);

    // Changing ttsModel must miss cache
    const gStudio2 = await synthesizeStudioRussianVoiceover(studioSeg, studioDir, {
      provider: 'gemini',
      apiKey: 'MOCK_KEY',
      voiceId: 'voice_fixed',
      ttsModel: 'gemini-3.8-pro-tts',
      fetchImpl: geminiFetch,
    });
    assert.equal(gStudio2[0].cached, false);
    assert.equal(geminiTtsCalls, 2);

    // Gemini studio refreshTts failure unlinks stale meta
    failGeminiTts = true;
    await assert.rejects(
      synthesizeStudioRussianVoiceover(studioSeg, studioDir, {
        provider: 'gemini',
        apiKey: 'MOCK_KEY',
        voiceId: 'voice_fixed',
        ttsModel: 'gemini-3.8-flash-tts',
        refreshTts: true,
        fetchImpl: geminiFetch,
      })
    );
    failGeminiTts = false;
    const gStudioAfterFail = await synthesizeStudioRussianVoiceover(studioSeg, studioDir, {
      provider: 'gemini',
      apiKey: 'MOCK_KEY',
      voiceId: 'voice_fixed',
      ttsModel: 'gemini-3.8-flash-tts',
      fetchImpl: geminiFetch,
    });
    assert.equal(gStudioAfterFail[0].cached, false);

    // Gemini monologue: ttsModel + boundary split + refreshTts unlink
    const monoDir = path.join(tmpDir, 'gemini-mono');
    const gMono1 = await synthesizeSingleTakeRussianMonologue(segA, monoDir, {
      provider: 'gemini',
      apiKey: 'MOCK_KEY',
      voiceId: 'voice_fixed',
      ttsModel: 'gemini-3.8-flash-tts',
      fetchImpl: geminiFetch,
    });
    assert.equal(gMono1[0].cached, false);

    const gMonoModelChange = await synthesizeSingleTakeRussianMonologue(segA, monoDir, {
      provider: 'gemini',
      apiKey: 'MOCK_KEY',
      voiceId: 'voice_fixed',
      ttsModel: 'gemini-3.8-pro-tts',
      fetchImpl: geminiFetch,
    });
    assert.equal(gMonoModelChange[0].cached, false);

    const gMonoRebalanced = await synthesizeSingleTakeRussianMonologue(segRebalanced, monoDir, {
      provider: 'gemini',
      apiKey: 'MOCK_KEY',
      voiceId: 'voice_fixed',
      ttsModel: 'gemini-3.8-flash-tts',
      fetchImpl: geminiFetch,
    });
    assert.equal(gMonoRebalanced[0].cached, false);

    failGeminiTts = true;
    await assert.rejects(
      synthesizeSingleTakeRussianMonologue(segA, monoDir, {
        provider: 'gemini',
        apiKey: 'MOCK_KEY',
        voiceId: 'voice_fixed',
        ttsModel: 'gemini-3.8-flash-tts',
        refreshTts: true,
        fetchImpl: geminiFetch,
      })
    );
    failGeminiTts = false;
    const gMonoAfterFail = await synthesizeSingleTakeRussianMonologue(segA, monoDir, {
      provider: 'gemini',
      apiKey: 'MOCK_KEY',
      voiceId: 'voice_fixed',
      ttsModel: 'gemini-3.8-flash-tts',
      fetchImpl: geminiFetch,
    });
    assert.equal(gMonoAfterFail[0].cached, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
