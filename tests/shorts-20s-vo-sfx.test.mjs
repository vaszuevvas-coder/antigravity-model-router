import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  analyzeWavBufferAcousticMetrics,
  auditSfxCueVariety,
  synthesizeProceduralWavBuffer,
} from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import { normalizeRussianVoiceoverText, stripTtsMarkersForPlainText } from '../scripts/lib/edge-tts-v2.mjs';
import {
  alignMonologueWordsToSegments,
  detectPcmWavSpeechBoundsMs,
  ensureDesignedChannelVoice,
  extractWordsFromTranscribeResponse,
  generateLyriaSoundtrack,
  prepareGeminiTranscript,
  synthesizeGemini38Segment,
  synthesizeSingleTakeRussianMonologue,
} from '../scripts/lib/gemini-media-engine.mjs';
import { alignShortsTimeline, buildAtempoFilters } from '../scripts/render-shorts-ru.mjs';

registerSuiteLifecycle(test);

test('Shorts Russian TTS normalization restores mandatory ё and loanword phonetics', () => {
  const raw = 'Тяжелая модель для Antigravity и The Tunnel еще не подберет WebGL2 в RAM';
  const norm = normalizeRussianVoiceoverText(raw);
  assert.match(norm, /Тяжёлая/);
  assert.match(norm, /Антигравити/);
  assert.match(norm, /Зэ Таннел/);
  assert.match(norm, /ещё/);
  assert.match(norm, /подберёт/);
  assert.match(norm, /Веб-Джи-Эль два/);
  assert.match(norm, /оперативка/i);

  const transcript = prepareGeminiTranscript('Тяжелая модель | лимит пустой');
  assert.equal(transcript, 'Тяжёлая модель <short pause> лимит пустой');
  assert.equal(stripTtsMarkersForPlainText('один | два [pause:120ms] три'), 'один, два, три');
});

test('compose-video-sfx supports 3D stereo Haas synthesis, round-robin pitch detune, and cue variety audit', () => {
  const wavA = synthesizeProceduralWavBuffer('click', { stereo: true, variantIndex: 0, pan: -0.3 });
  const wavB = synthesizeProceduralWavBuffer('click', { stereo: true, variantIndex: 2, pan: 0.3 });
  assert.equal(Buffer.compare(wavA, wavB) !== 0, true, 'Round-robin variants must produce distinct waveforms');

  const mA = analyzeWavBufferAcousticMetrics(wavA);
  assert.equal(mA.ok, true);
  assert.equal(mA.channels, 2);
  assert.equal(mA.clippingSamples, 0);
  assert.ok(mA.stereoWidth > 0, 'Stereo Haas output should have measurable stereo width');

  const dropWav = synthesizeProceduralWavBuffer('sub_drop', { stereo: true, variantIndex: 1 });
  assert.equal(analyzeWavBufferAcousticMetrics(dropWav).ok, true);

  const badVariety = auditSfxCueVariety([
    { timeSec: 0.1, kind: 'click', variantIndex: 0 },
    { timeSec: 0.3, kind: 'click', variantIndex: 0 },
  ]);
  assert.equal(badVariety.ok, false);
  assert.ok(badVariety.issues.includes('consecutive_identical_cue'));

  const goodVariety = auditSfxCueVariety([
    { timeSec: 0.05, kind: 'sub_drop', variantIndex: 0 },
    { timeSec: 0.45, kind: 'glitch_snap', variantIndex: 1 },
    { timeSec: 1.05, kind: 'scan_sweep', variantIndex: 2 },
    { timeSec: 1.45, kind: 'glass_ping', variantIndex: 3 },
  ]);
  assert.equal(goodVariety.ok, true);
  assert.equal(goodVariety.distinctKinds.length, 4);
});

test('gemini-media-engine handles Voice Design, Gemini 3.8 TTS, Transcribe word parsing & Lyria 429 fallback cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-media-test-'));
  try {
    const sampleWav = synthesizeProceduralWavBuffer('chime', { durationSec: 0.4 });
    const mockFetch = async (url, init = {}) => {
      if (String(url).endsWith('/voices') && init.method === 'POST') {
        return new Response(JSON.stringify({
          id: 'voice_mock_ru_host',
          display_name: 'Mock Host',
          sample_audio: { data: sampleWav.toString('base64'), mime_type: 'audio/wav' },
        }), { status: 200 });
      }
      if (String(url).includes('/voices/voice_mock_ru_host')) {
        return new Response(JSON.stringify({ id: 'voice_mock_ru_host' }), { status: 200 });
      }
      if (String(url).endsWith('/interactions')) {
        const body = JSON.parse(init.body || '{}');
        if (body.model === 'gemini-3.8-flash-tts') {
          return new Response(JSON.stringify({
            steps: [{ type: 'model_output', content: [{ type: 'audio', data: sampleWav.toString('base64'), mime_type: 'audio/wav' }] }],
          }), { status: 200 });
        }
        if (String(body.model).startsWith('lyria-')) {
          return new Response(JSON.stringify({
            error: { message: 'Rate limit exceeded (limit: 0 input tokens per minute on Free Tier).' },
          }), { status: 429 });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const voice = await ensureDesignedChannelVoice({
      cacheDir: tmpDir,
      apiKey: 'TEST_MOCK_KEY_ONLY',
      fetchImpl: mockFetch,
    });
    assert.equal(voice.voiceId, 'voice_mock_ru_host');
    assert.equal(fs.existsSync(path.join(tmpDir, 'voice-profile.json')), true);

    const outWav = path.join(tmpDir, 'seg.wav');
    const ttsRes = await synthesizeGemini38Segment({
      text: 'Тяжелая модель | лимит пустой',
      style: 'Urgent hook',
      voiceId: voice.voiceId,
      outWavPath: outWav,
      apiKey: 'TEST_MOCK_KEY_ONLY',
      fetchImpl: mockFetch,
    });
    assert.equal(ttsRes.engine, 'gemini-3.8-flash-tts');
    assert.ok(ttsRes.durationSec > 0.3);
    assert.equal(detectPcmWavSpeechBoundsMs(fs.readFileSync(outWav)).durationMs >= 350, true);

    const trParsed = extractWordsFromTranscribeResponse({
      steps: [{
        type: 'model_output',
        content: [{
          type: 'text',
          annotations: [
            { word: 'Тяжёлая', start_time: '0.10s', end_time: '0.50s' },
            { word: 'модель', start_time: '0.50s', end_time: '0.95s' },
          ],
        }],
      }],
    }, 'Тяжёлая модель');
    assert.equal(trParsed.source, 'gemini-3.5-transcribe');
    assert.equal(trParsed.words.length, 2);
    assert.equal(trParsed.words[0].offsetMs, 100);
    assert.equal(trParsed.words[1].durationMs, 450);

    const lyriaFallback = await generateLyriaSoundtrack({
      outMp3Path: path.join(tmpDir, 'lyria.mp3'),
      prompt: 'Instrumental dark synth',
      apiKey: 'TEST_MOCK_KEY_ONLY',
      allowProceduralFallback: true,
      fetchImpl: mockFetch,
    });
    assert.equal(lyriaFallback.ok, false);
    assert.equal(lyriaFallback.fallbackRequired, true);
    assert.equal(lyriaFallback.status, 429);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('alignShortsTimeline locks 5 beats into exact 20.00s contiguous chapters', () => {
  const fakeTts = Array.from({ length: 5 }, (_, i) => ({
    id: `s${i + 1}`,
    engine: 'gemini-3.8-flash-tts',
    audioPath: `s${i + 1}.wav`,
    durationSec: 4.5,
    speechStartMs: 100,
    speechEndMs: 4200,
    words: [
      { text: 'раз', offsetMs: 100, durationMs: 300 },
      { text: 'два', offsetMs: 450, durationMs: 350 },
    ],
  }));
  const res = alignShortsTimeline(fakeTts, undefined, 20.0);
  assert.equal(res.chapters.length, 5);
  assert.equal(res.chapters[0].start, 0);
  assert.equal(res.chapters[4].end, 20);
  for (let i = 0; i < res.chapters.length - 1; i++) {
    assert.equal(res.chapters[i].end, res.chapters[i + 1].start);
    assert.ok(res.chapters[i].start < res.chapters[i].end);
  }
});

test('single-take Russian monologue + Voice Remixing preserves 1.000x zero time-stretch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-monologue-test-'));
  try {
    const monoWav = synthesizeProceduralWavBuffer('chime', { durationSec: 18.0 });
    let ttsCalls = 0;
    let transcribeCalls = 0;
    let postedBaseVoice = '';

    const segs = [
      { id: 's1', ttsText: 'Сливаешь квоту?' },
      { id: 's2', ttsText: 'Модель грузит лишнее.' },
      { id: 's3', ttsText: 'Плагин сбережёт токены.' },
      { id: 's4', ttsText: 'Срез за миллисекунду.' },
      { id: 's5', ttsText: 'Бесплатно и быстро.' },
    ];

    const fakeWords = [
      { word: 'Сливаешь', start_time: '0.10s', end_time: '0.90s' },
      { word: 'квоту?', start_time: '0.90s', end_time: '1.80s' },
      { word: 'Модель', start_time: '2.20s', end_time: '3.20s' },
      { word: 'грузит', start_time: '3.20s', end_time: '4.10s' },
      { word: 'лишнее.', start_time: '4.10s', end_time: '5.50s' },
      { word: 'Плагин', start_time: '6.00s', end_time: '7.20s' },
      { word: 'сбережёт', start_time: '7.20s', end_time: '8.40s' },
      { word: 'токены.', start_time: '8.40s', end_time: '9.80s' },
      { word: 'Срез', start_time: '10.20s', end_time: '11.40s' },
      { word: 'за', start_time: '11.40s', end_time: '11.90s' },
      { word: 'миллисекунду.', start_time: '11.90s', end_time: '13.60s' },
      { word: 'Бесплатно', start_time: '14.10s', end_time: '15.40s' },
      { word: 'и', start_time: '15.40s', end_time: '15.80s' },
      { word: 'быстро.', start_time: '15.80s', end_time: '17.40s' },
    ];

    const mockFetch = async (url, init = {}) => {
      if (String(url).endsWith('/voices') && init.method === 'POST') {
        const body = JSON.parse(init.body || '{}');
        postedBaseVoice = body?.voice?.prompted?.base_voice || '';
        return new Response(JSON.stringify({ id: 'voice_remixed_ru_1', display_name: 'RU Remixed' }), { status: 200 });
      }
      if (String(url).endsWith('/interactions')) {
        const body = JSON.parse(init.body || '{}');
        if (body.model === 'gemini-3.8-flash-tts') {
          ttsCalls++;
          return new Response(JSON.stringify({
            steps: [{ type: 'model_output', content: [{ type: 'audio', data: monoWav.toString('base64'), mime_type: 'audio/wav' }] }],
          }), { status: 200 });
        }
        if (body.model === 'gemini-3.5-transcribe') {
          transcribeCalls++;
          return new Response(JSON.stringify({
            steps: [{ type: 'model_output', content: [{ type: 'text', annotations: fakeWords }] }],
          }), { status: 200 });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const monoRes = await synthesizeSingleTakeRussianMonologue(segs, tmpDir, {
      apiKey: 'TEST_MOCK_KEY_ONLY',
      baseVoice: 'ru-ru-concierge-1',
      fetchImpl: mockFetch,
    });

    assert.equal(postedBaseVoice, 'ru-ru-concierge-1');
    assert.equal(ttsCalls, 1, 'Must synthesize one unbroken monologue call');
    assert.equal(transcribeCalls, 1, 'Must transcribe once for word alignment');
    assert.equal(monoRes.length, 5);
    assert.equal(monoRes.every((r) => r.singleTake === true && r.audioPath === monoRes[0].audioPath), true);

    const aligned = alignShortsTimeline(monoRes, segs.map((s) => ({ ...s, displayGroups: [{ words: [s.ttsText], ttsCount: 1 }] })), 20.0);
    assert.equal(aligned.tempoRatio, 1.0, 'Speech under 19.6s must lock at 1.000x zero time-stretch');
    assert.deepEqual(buildAtempoFilters(aligned.tempoRatio), [], '1.000x must inject zero ffmpeg atempo filters');
    assert.equal(aligned.chapters[0].start, 0);
    assert.equal(aligned.chapters[4].end, 20);
    const directMap = alignMonologueWordsToSegments(fakeWords.map((w) => ({ text: w.word, offsetMs: parseFloat(w.start_time) * 1000, durationMs: 400 })), segs.map((s) => s.ttsText));
    assert.equal(directMap[2].words[0].text, 'Плагин');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
