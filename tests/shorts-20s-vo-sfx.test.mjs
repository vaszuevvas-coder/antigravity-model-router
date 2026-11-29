import test from 'node:test';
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
  detectPcmWavSpeechBoundsMs,
  ensureDesignedChannelVoice,
  extractWordsFromTranscribeResponse,
  generateLyriaSoundtrack,
  prepareGeminiTranscript,
  synthesizeGemini38Segment,
} from '../scripts/lib/gemini-media-engine.mjs';
import { alignShortsTimeline } from '../scripts/render-shorts-ru.mjs';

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
