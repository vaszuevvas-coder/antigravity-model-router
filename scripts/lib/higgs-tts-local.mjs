#!/usr/bin/env node
/**
 * @file higgs-tts-local.mjs
 * @description Local HTTP adapter for Boson AI Higgs Audio v3 (4B) TTS:
 *   - Compatible with Higgs Audio v3 Studio local API (http://127.0.0.1:7077)
 *     and SGLang-Omni / vLLM-Omni / Boson OpenAI-compatible /v1/audio/speech.
 *   - Supports zero-shot voice cloning via /v1/higgs/voice-clone or saved speakers (`speaker:<id>`).
 *   - Preserves Higgs v3 inline control tags (<|emotion:...|>, <|style:...|>, <|prosody:...|>, <|sfx:...|>).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeRussianVoiceoverText,
  probeAudioDurationSec,
  stripTtsMarkersForPlainText,
} from './edge-tts-v2.mjs';

const DEFAULT_HIGGS_URL = 'http://127.0.0.1:7077';
const VALID_PROVIDERS = new Set(['auto', 'higgs', 'gemini', 'edge']);

export function resolveHiggsTtsConfig(rawOpts = {}) {
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const rawUrl = String(
    opts.higgsUrl || opts.baseUrl || process.env.HIGGS_TTS_URL || DEFAULT_HIGGS_URL
  ).trim();
  const baseUrl = rawUrl.replace(/\/+$/, '').replace(/\/v1$/i, '') || DEFAULT_HIGGS_URL;
  const apiKey = String(opts.higgsApiKey ?? process.env.HIGGS_API_KEY ?? '').trim();
  const model = String(
    opts.higgsModel || opts.model || process.env.HIGGS_TTS_MODEL || 'current'
  ).trim();
  const voice = String(
    opts.higgsVoice || opts.voice || process.env.HIGGS_TTS_VOICE || 'default'
  ).trim();
  const rawProvider = String(
    opts.provider || process.env.TTS_PROVIDER || 'auto'
  ).trim().toLowerCase();
  const provider = VALID_PROVIDERS.has(rawProvider) ? rawProvider : 'auto';
  const timeoutMs = Number.isFinite(Number(opts.timeoutMs || process.env.HIGGS_TTS_TIMEOUT_MS))
    ? Math.max(5000, Number(opts.timeoutMs || process.env.HIGGS_TTS_TIMEOUT_MS))
    : 240000;
  const temperature = Number.isFinite(Number(opts.temperature)) ? Number(opts.temperature) : 0.85;
  const topP = Number.isFinite(Number(opts.topP)) ? Number(opts.topP) : 0.95;
  const topK = Number.isFinite(Number(opts.topK)) ? Math.round(Number(opts.topK)) : 50;
  const maxTokens = Number.isFinite(Number(opts.maxTokens)) ? Math.round(Number(opts.maxTokens)) : 1024;
  const seed = Number.isFinite(Number(opts.seed)) ? Math.round(Number(opts.seed)) : null;
  const refAudioPath = String(
    opts.refAudioPath ?? process.env.HIGGS_REF_AUDIO ?? ''
  ).trim();
  const refText = String(
    opts.refText ?? process.env.HIGGS_REF_TEXT ?? ''
  ).trim();

  return {
    baseUrl,
    apiKey,
    model,
    voice,
    provider,
    timeoutMs,
    temperature,
    topP,
    topK,
    maxTokens,
    seed,
    refAudioPath,
    refText,
    speechUrl: `${baseUrl}/v1/audio/speech`,
    voiceCloneUrl: `${baseUrl}/v1/higgs/voice-clone`,
    healthUrl: `${baseUrl}/health`,
    modelsUrl: `${baseUrl}/v1/models`,
  };
}

export async function isHiggsTtsServerAvailable(rawOpts = {}) {
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const cfg = resolveHiggsTtsConfig(opts);
  if (cfg.provider === 'gemini' || cfg.provider === 'edge') {
    return false;
  }

  const fetchImpl = opts.fetchImpl || fetch;
  const probeTimeoutMs = Number.isFinite(Number(opts.probeTimeoutMs))
    ? Math.max(200, Number(opts.probeTimeoutMs))
    : 1500;

  async function probe(url, useAuth = false) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
    try {
      const headers = {};
      if (useAuth && cfg.apiKey) {
        headers.Authorization = `Bearer ${cfg.apiKey}`;
      }
      const res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
      return res.status;
    } catch {
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }

  const healthStatus = await probe(cfg.healthUrl, false);
  if (healthStatus >= 200 && healthStatus < 500 && healthStatus !== 404) {
    return true;
  }
  if (healthStatus === 404 || healthStatus === 401 || healthStatus === 403) {
    const modelsStatus = await probe(cfg.modelsUrl, true);
    if (modelsStatus >= 200 && modelsStatus < 500) {
      return true;
    }
  }
  return false;
}

export function prepareHiggsTranscript(rawText = '') {
  const input = String(rawText || '').trim();
  if (!input) return '';

  // Protect Higgs v3 <|category:tag|> control tokens before Russian lexicon normalization.
  const tags = [];
  const placeholderFor = (tag) => {
    const idx = tags.push(tag) - 1;
    return `__HIGGS_TAG_${idx}__`;
  };

  let masked = input
    .replace(/<\|[^|>]+\|>/g, (m) => placeholderFor(m))
    .replace(/<\s*breath\s*>/gi, () => ` ${placeholderFor('<|prosody:pause|>')} `)
    .replace(/<\s*short\s+pause\s*>/gi, () => ` ${placeholderFor('<|prosody:pause|>')} `)
    .replace(/\s*\|\s*/g, () => ` ${placeholderFor('<|prosody:pause|>')} `)
    .replace(/\s*\[pause:\s*\d+\s*ms\]\s*/gi, () => ` ${placeholderFor('<|prosody:pause|>')} `);

  // Strip stray non-Higgs XML tags while keeping placeholder markers intact.
  masked = masked.replace(/<[^>]+>/g, ' ');

  let normalized = normalizeRussianVoiceoverText(masked);
  normalized = normalized
    .replace(/__HIGGS_TAG_(\d+)__/g, (_, rawIdx) => tags[Number(rawIdx)] || '')
    .replace(/[ \t]+/g, ' ')
    .trim();

  // Enforce Higgs PROMPTING.md rule: no space between <|sfx:tag|> and attached onomatopoeia.
  normalized = normalized.replace(/(<\|sfx:[^|>]+\|>)\s+/g, '$1');
  return normalized;
}

export function detectHiggsWavSpeechBoundsMs(wavBuffer) {
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
    return { durationMs: 0, speechStartMs: 0, speechEndMs: 0 };
  }
  if (wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
    return { durationMs: 0, speechStartMs: 0, speechEndMs: 0 };
  }

  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;

  let pos = 12;
  while (pos + 8 <= wavBuffer.length) {
    const id = wavBuffer.toString('ascii', pos, pos + 4);
    const sz = wavBuffer.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ' && body + 16 <= wavBuffer.length) {
      channels = wavBuffer.readUInt16LE(body + 2) || 1;
      sampleRate = wavBuffer.readUInt32LE(body + 4) || 24000;
      bitsPerSample = wavBuffer.readUInt16LE(body + 14) || 16;
    } else if (id === 'data') {
      dataOffset = body;
      dataLength = Math.min(sz, wavBuffer.length - body);
      break;
    }
    pos = body + sz + (sz % 2);
  }

  if (dataOffset < 0 || bitsPerSample !== 16 || dataLength < 2) {
    return { durationMs: 0, speechStartMs: 0, speechEndMs: 0 };
  }

  const totalFrames = Math.floor(dataLength / (2 * channels));
  const durationMs = Math.round((totalFrames / sampleRate) * 1000);
  const winFrames = Math.max(1, Math.round(sampleRate * 0.01));
  let firstActiveFrame = -1;
  let lastActiveFrame = -1;

  for (let f = 0; f < totalFrames; f += winFrames) {
    const end = Math.min(totalFrames, f + winFrames);
    let peak = 0;
    for (let j = f; j < end; j++) {
      const s = Math.abs(wavBuffer.readInt16LE(dataOffset + j * channels * 2) / 32768);
      if (s > peak) peak = s;
    }
    if (peak >= 0.014) {
      if (firstActiveFrame < 0) firstActiveFrame = f;
      lastActiveFrame = end;
    }
  }

  if (firstActiveFrame < 0) {
    return { durationMs, speechStartMs: 0, speechEndMs: durationMs };
  }
  const speechStartMs = Math.max(0, Math.round((firstActiveFrame / sampleRate) * 1000));
  const speechEndMs = Math.min(durationMs, Math.round((lastActiveFrame / sampleRate) * 1000));
  return { durationMs, speechStartMs, speechEndMs: Math.max(speechStartMs + 120, speechEndMs) };
}

export function buildHiggsWeightedWordTimings(rawText = '', speechStartMs = 0, speechEndMs = 0) {
  const withoutTags = String(rawText || '')
    .replace(/<\|[^|>]+\|>/g, ' ')
    .replace(/<[^>]+>/g, ' ');
  const clean = stripTtsMarkersForPlainText(withoutTags);
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const span = Math.max(200, speechEndMs - speechStartMs);
  const weights = tokens.map((t) => Math.max(2, t.replace(/[^\p{L}\p{N}]/gu, '').length));
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  let cursor = speechStartMs;
  return tokens.map((tok, i) => {
    const dur = Math.max(60, Math.round((weights[i] / totalW) * span));
    const entry = { text: tok, offsetMs: cursor, durationMs: dur };
    cursor += dur;
    return entry;
  });
}

function isRiffWaveBuffer(buf) {
  return (
    Buffer.isBuffer(buf)
    && buf.length >= 44
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WAVE'
  );
}

export async function synthesizeHiggsV3Segment(rawOpts = {}) {
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const text = String(opts.text || '').trim();
  const outWavPath = String(opts.outWavPath || '').trim();
  if (!text || !outWavPath) {
    throw new Error('synthesizeHiggsV3Segment requires non-empty text and outWavPath');
  }

  const cfg = resolveHiggsTtsConfig(opts);
  const fetchImpl = opts.fetchImpl || fetch;
  const style = String(opts.style || '').trim();
  const transcript = prepareHiggsTranscript(text);

  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }

  async function postJson(url, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    try {
      return await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  const samplingFields = {
    max_tokens: cfg.maxTokens,
    temperature: cfg.temperature,
    top_p: cfg.topP,
    top_k: cfg.topK,
    ...(cfg.seed !== null ? { seed: cfg.seed } : {}),
  };

  let res;
  if (cfg.refAudioPath) {
    res = await postJson(cfg.voiceCloneUrl, {
      input: transcript,
      reference_audio_path: cfg.refAudioPath,
      ...(cfg.refText ? { reference_text: cfg.refText } : {}),
      response_format: 'wav',
      ...samplingFields,
    });
    if (res.status === 404) {
      // Fallback for SGLang-Omni / OpenAI-compatible servers that accept references on /v1/audio/speech.
      res = await postJson(cfg.speechUrl, {
        model: cfg.model,
        input: transcript,
        references: [{ audio_path: cfg.refAudioPath, text: cfg.refText || '' }],
        response_format: 'wav',
        max_new_tokens: cfg.maxTokens,
        temperature: cfg.temperature,
        top_k: cfg.topK,
        ...(style ? { instructions: style } : {}),
      });
    }
  } else {
    res = await postJson(cfg.speechUrl, {
      model: cfg.model,
      input: transcript,
      voice: cfg.voice,
      response_format: 'wav',
      ...samplingFields,
      ...(style ? { instructions: style } : {}),
    });
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Higgs TTS request failed (${res.status}): ${errText.slice(0, 320)}`);
    err.status = res.status;
    throw err;
  }

  const rawBuf = Buffer.from(await res.arrayBuffer());
  if (rawBuf.length === 0) {
    throw new Error('Higgs TTS returned an empty audio payload');
  }

  fs.mkdirSync(path.dirname(path.resolve(outWavPath)), { recursive: true });
  let wavBuf;
  if (isRiffWaveBuffer(rawBuf)) {
    fs.writeFileSync(outWavPath, rawBuf);
    wavBuf = rawBuf;
  } else {
    const tmpAudio = `${outWavPath}.tmp-${crypto.randomBytes(4).toString('hex')}.bin`;
    fs.writeFileSync(tmpAudio, rawBuf);
    try {
      execFileSync('ffmpeg', [
        '-y', '-i', tmpAudio,
        '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le',
        outWavPath,
      ], { stdio: 'ignore', windowsHide: true });
    } finally {
      try { fs.unlinkSync(tmpAudio); } catch {}
    }
    wavBuf = fs.readFileSync(outWavPath);
  }

  const bounds = detectHiggsWavSpeechBoundsMs(wavBuf);
  const durationSec = bounds.durationMs > 0 ? bounds.durationMs / 1000 : probeAudioDurationSec(outWavPath);

  return {
    engine: 'higgs-audio-v3',
    model: cfg.model,
    voice: cfg.voice,
    transcript,
    audioPath: outWavPath,
    durationSec,
    speechStartMs: bounds.speechStartMs,
    speechEndMs: bounds.speechEndMs,
    bytes: wavBuf.length,
  };
}

export async function synthesizeHiggsRussianVoiceover(segments, outDir, rawOpts = {}) {
  const options = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const cfg = resolveHiggsTtsConfig(options);
  const segList = Array.isArray(segments) ? segments : [];
  const absOutDir = path.resolve(outDir);
  fs.mkdirSync(absOutDir, { recursive: true });

  const results = [];
  for (const seg of segList) {
    if (!seg || typeof seg !== 'object' || !seg.id) continue;
    const segId = String(seg.id).trim();
    if (!segId || segId === '.' || segId === '..' || /[/\\:\0]/.test(segId)) {
      throw new Error(`Invalid voiceover segment id: "${seg.id}"`);
    }

    const rawText = String(seg.ttsText || seg.text || '').trim();
    const style = String(seg.style || options.defaultStyle || '').trim();
    const transcript = prepareHiggsTranscript(rawText);
    const cacheKey = crypto
      .createHash('sha1')
      .update(`higgs-v3|${cfg.model}|${cfg.voice}|${cfg.refAudioPath}|${cfg.refText}|${style}|${transcript}`)
      .digest('hex')
      .slice(0, 10);

    const wavPath = path.join(absOutDir, `${segId}-${cacheKey}.wav`);
    const metaPath = path.join(absOutDir, `${segId}-${cacheKey}.json`);

    if (!options.refreshTts && fs.existsSync(wavPath) && fs.existsSync(metaPath)) {
      try {
        const cachedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (cachedMeta && Array.isArray(cachedMeta.words) && cachedMeta.durationSec > 0) {
          results.push({ ...cachedMeta, audioPath: wavPath, cached: true });
          continue;
        }
      } catch {}
    }

    const synth = await synthesizeHiggsV3Segment({
      ...options,
      text: rawText,
      style,
      outWavPath: wavPath,
    });

    const words = buildHiggsWeightedWordTimings(rawText, synth.speechStartMs, synth.speechEndMs);
    const record = {
      id: segId,
      displayText: seg.displayText || seg.text,
      ttsText: rawText,
      transcript: synth.transcript,
      style,
      engine: synth.engine,
      voiceId: cfg.voice,
      voiceEngine: cfg.refAudioPath ? 'higgs-voice-clone' : 'higgs-local',
      audioPath: wavPath,
      durationSec: synth.durationSec,
      speechStartMs: synth.speechStartMs,
      speechEndMs: synth.speechEndMs,
      wordTimingSource: 'pcm-weighted-alignment',
      words,
      bytes: synth.bytes,
    };
    fs.writeFileSync(metaPath, JSON.stringify(record, null, 2), 'utf8');
    results.push({ ...record, cached: false });
    if (typeof options.onProgress === 'function') {
      options.onProgress({
        index: results.length,
        total: segList.length,
        id: segId,
        durationSec: synth.durationSec,
      });
    } else if (options.quiet !== true && !process.env.NODE_TEST_CONTEXT) {
      console.log(`      [Higgs CUDA] Озвучено ${results.length}/${segList.length} (${segId}, ${synth.durationSec.toFixed(1)}с)`);
    }
  }

  return results;
}
