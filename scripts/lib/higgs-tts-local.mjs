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
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function sleepSyncMs(ms) {
  const duration = Math.max(1, Math.round(Number(ms) || 1));
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, duration);
  } catch {
    const deadline = Date.now() + duration;
    while (Date.now() < deadline) {
      // Busy-wait fallback when Atomics.wait is unavailable
    }
  }
}

function renameWithRetrySync(srcPath, destPath, {
  maxAttempts = 8,
  baseDelayMs = 20,
  renameSyncImpl = null,
} = {}) {
  const attempts = Math.max(1, Math.round(Number(maxAttempts) || 1));
  const doRename = typeof renameSyncImpl === 'function'
    ? renameSyncImpl
    : (src, dst) => fs.renameSync(src, dst);
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      doRename(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_RENAME_CODES.has(err?.code) || attempt >= attempts) {
        throw err;
      }
      sleepSyncMs(baseDelayMs * attempt);
    }
  }
  throw lastErr;
}

function parseOptionalFiniteNumber(val) {
  if (val === undefined || val === null || typeof val === 'boolean') return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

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
  const rawTimeoutMs = parseOptionalFiniteNumber(opts.timeoutMs)
    ?? parseOptionalFiniteNumber(process.env.HIGGS_TTS_TIMEOUT_MS);
  const timeoutMs = rawTimeoutMs !== null ? Math.max(5000, Math.round(rawTimeoutMs)) : 240000;
  const temperature = parseOptionalFiniteNumber(opts.temperature) ?? 0.85;
  const topP = parseOptionalFiniteNumber(opts.topP) ?? 0.95;
  const rawTopK = parseOptionalFiniteNumber(opts.topK);
  const topK = rawTopK !== null ? Math.round(rawTopK) : 50;
  const rawMaxTokens = parseOptionalFiniteNumber(opts.maxTokens);
  const maxTokens = rawMaxTokens !== null ? Math.round(rawMaxTokens) : 1024;
  const rawSeed = parseOptionalFiniteNumber(opts.seed);
  const seed = rawSeed !== null ? Math.round(rawSeed) : null;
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
  const rawProbeTimeoutMs = parseOptionalFiniteNumber(opts.probeTimeoutMs);
  const probeTimeoutMs = rawProbeTimeoutMs !== null ? Math.max(200, Math.round(rawProbeTimeoutMs)) : 1500;

  async function probe(url, useAuth = false) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
    try {
      const headers = {};
      if (useAuth && cfg.apiKey) {
        headers.Authorization = `Bearer ${cfg.apiKey}`;
      }
      const res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
      const status = Number(res?.status) || 0;
      let data = null;
      if (status >= 200 && status < 300) {
        const bodyText = await res.text().catch(() => '');
        if (bodyText) {
          try { data = JSON.parse(bodyText); } catch {}
        }
      } else {
        try { await res?.body?.cancel?.(); } catch {}
      }
      return { status, data };
    } catch {
      return { status: 0, data: null };
    } finally {
      clearTimeout(timer);
    }
  }

  const health = await probe(cfg.healthUrl, false);
  if (health.status >= 200 && health.status < 300) {
    if (health.data && typeof health.data === 'object') {
      if (health.data.loaded === false) return false;
      if (typeof health.data.status === 'string' && /^(loading|starting|initializing|error|unhealthy)$/i.test(health.data.status.trim())) {
        return false;
      }
    }
    return true;
  }
  if (health.status === 404 || health.status === 401 || health.status === 403) {
    const models = await probe(cfg.modelsUrl, true);
    if (models.status >= 200 && models.status < 300) {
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
    .replace(/<\s*breath\s*\/?>/gi, () => ` ${placeholderFor('<|prosody:pause|>')} `)
    .replace(/<\s*short\s+pause\s*\/?>/gi, () => ` ${placeholderFor('<|prosody:pause|>')} `)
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

  let hasFmt = false;
  let audioFormat = 0;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataLength = 0;

  let pos = 12;
  while (pos + 8 <= wavBuffer.length) {
    const id = wavBuffer.toString('ascii', pos, pos + 4);
    const sz = wavBuffer.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ' && sz >= 16 && body + 16 <= wavBuffer.length) {
      hasFmt = true;
      audioFormat = wavBuffer.readUInt16LE(body);
      channels = wavBuffer.readUInt16LE(body + 2);
      sampleRate = wavBuffer.readUInt32LE(body + 4);
      bitsPerSample = wavBuffer.readUInt16LE(body + 14);
    } else if (id === 'data' && dataOffset < 0) {
      dataOffset = body;
      dataLength = Math.min(sz, wavBuffer.length - body);
    }
    if (hasFmt && dataOffset >= 0) break;
    pos = body + sz + (sz % 2);
  }

  if (!hasFmt || dataOffset < 0 || audioFormat !== 1 || bitsPerSample !== 16 || channels < 1 || sampleRate < 1 || dataLength < 2) {
    return { durationMs: 0, speechStartMs: 0, speechEndMs: 0 };
  }

  const totalFrames = Math.floor(dataLength / (2 * channels));
  if (totalFrames < 1) {
    return { durationMs: 0, speechStartMs: 0, speechEndMs: 0 };
  }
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
  return {
    durationMs,
    speechStartMs,
    speechEndMs: Math.min(durationMs, Math.max(speechStartMs + 120, speechEndMs)),
  };
}

export function buildHiggsWeightedWordTimings(rawText = '', speechStartMs = 0, speechEndMs = 0) {
  const withoutTags = String(rawText || '')
    .replace(/<\|[^|>]+\|>/g, ' ')
    .replace(/<[^>]+>/g, ' ');
  const clean = stripTtsMarkersForPlainText(withoutTags);
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const safeStart = Number.isFinite(speechStartMs) ? Math.max(0, Math.round(speechStartMs)) : 0;
  const safeEnd = Number.isFinite(speechEndMs) ? Math.round(speechEndMs) : 0;
  const hasValidSpan = safeEnd > safeStart;
  const span = hasValidSpan
    ? Math.max(1, safeEnd - safeStart)
    : Math.max(200, tokens.length * 320);
  const targetEnd = safeStart + span;
  const weights = tokens.map((t) => Math.max(2, t.replace(/[^\p{L}\p{N}]/gu, '').length));
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  let cursor = safeStart;
  return tokens.map((tok, i) => {
    const remainingEnd = Math.max(0, targetEnd - cursor);
    const rawDur = i === tokens.length - 1
      ? remainingEnd
      : Math.max(1, Math.round((weights[i] / totalW) * span));
    const dur = Math.min(remainingEnd, rawDur);
    const entry = { text: tok, offsetMs: cursor, durationMs: dur };
    cursor = Math.min(targetEnd, cursor + dur);
    return entry;
  });
}

function isCanonicalPcm16Mono24kWav(buf) {
  if (
    !Buffer.isBuffer(buf)
    || buf.length < 44
    || buf.toString('ascii', 0, 4) !== 'RIFF'
    || buf.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return false;
  }
  let hasFmt = false;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let hasData = false;
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const sz = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ' && sz >= 16 && body + 16 <= buf.length) {
      hasFmt = true;
      audioFormat = buf.readUInt16LE(body);
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
    } else if (id === 'data') {
      hasData = sz >= 2 && (sz % 2) === 0 && sz <= (buf.length - body);
      break;
    }
    pos = body + sz + (sz % 2);
  }
  return hasFmt && hasData && audioFormat === 1 && bitsPerSample === 16 && channels === 1 && sampleRate === 24000;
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
  const execImpl = typeof opts.execFileSyncImpl === 'function' ? opts.execFileSyncImpl : execFileSync;
  const rawFfmpegTimeoutMs = parseOptionalFiniteNumber(opts.ffmpegTimeoutMs);
  const ffmpegTimeoutMs = rawFfmpegTimeoutMs !== null && rawFfmpegTimeoutMs > 0
    ? Math.max(1000, Math.round(rawFfmpegTimeoutMs))
    : 30000;
  const renameRetryOpts = {
    renameSyncImpl: opts.renameSyncImpl,
    baseDelayMs: opts.renameRetryDelayMs ?? 20,
  };
  const style = String(opts.style || '').trim();
  const transcript = prepareHiggsTranscript(text);

  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }

  async function postJsonAndRead(url, payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { ok: false, status: res.status, errText, rawBuf: null };
      }
      const rawBuf = Buffer.from(await res.arrayBuffer());
      return { ok: true, status: res.status, errText: '', rawBuf };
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
    res = await postJsonAndRead(cfg.voiceCloneUrl, {
      input: transcript,
      reference_audio_path: cfg.refAudioPath,
      ...(cfg.refText ? { reference_text: cfg.refText } : {}),
      response_format: 'wav',
      ...samplingFields,
    });
    if (res.status === 404) {
      // Fallback for SGLang-Omni / OpenAI-compatible servers that accept references on /v1/audio/speech.
      res = await postJsonAndRead(cfg.speechUrl, {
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
    res = await postJsonAndRead(cfg.speechUrl, {
      model: cfg.model,
      input: transcript,
      voice: cfg.voice,
      response_format: 'wav',
      ...samplingFields,
      ...(style ? { instructions: style } : {}),
    });
  }

  if (!res.ok) {
    const err = new Error(`Higgs TTS request failed (${res.status}): ${res.errText.slice(0, 320)}`);
    err.status = res.status;
    throw err;
  }

  const rawBuf = res.rawBuf;
  if (!rawBuf || rawBuf.length === 0) {
    throw new Error('Higgs TTS returned an empty audio payload');
  }

  const absOutWav = path.resolve(outWavPath);
  fs.mkdirSync(path.dirname(absOutWav), { recursive: true });
  let wavBuf;
  if (isCanonicalPcm16Mono24kWav(rawBuf)) {
    const tmpWav = `${absOutWav}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}.wav`;
    try {
      fs.writeFileSync(tmpWav, rawBuf);
      renameWithRetrySync(tmpWav, absOutWav, renameRetryOpts);
    } catch (err) {
      try { fs.unlinkSync(tmpWav); } catch {}
      throw err;
    }
    wavBuf = rawBuf;
  } else {
    const tmpAudio = `${absOutWav}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}.bin`;
    const tmpWav = `${absOutWav}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}.wav`;
    try {
      fs.writeFileSync(tmpAudio, rawBuf);
      execImpl('ffmpeg', [
        '-y', '-i', tmpAudio,
        '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le',
        tmpWav,
      ], { stdio: 'ignore', windowsHide: true, timeout: ffmpegTimeoutMs });
      wavBuf = fs.readFileSync(tmpWav);
      renameWithRetrySync(tmpWav, absOutWav, renameRetryOpts);
    } catch (err) {
      try { fs.unlinkSync(tmpWav); } catch {}
      throw err;
    } finally {
      try { fs.unlinkSync(tmpAudio); } catch {}
    }
  }

  const rawBounds = detectHiggsWavSpeechBoundsMs(wavBuf);
  let durationSec = rawBounds.durationMs > 0 ? rawBounds.durationMs / 1000 : 0;
  if (durationSec <= 0) {
    try {
      durationSec = probeAudioDurationSec(absOutWav, {
        execFileSyncImpl: execImpl,
        ffprobeTimeoutMs: opts.ffprobeTimeoutMs,
      });
    } catch {}
  }
  if (!(durationSec > 0)) {
    try { fs.unlinkSync(absOutWav); } catch {}
    throw new Error(`Higgs TTS produced empty or undecodable audio (durationSec=0): ${absOutWav}`);
  }
  const bounds = rawBounds.durationMs > 0
    ? rawBounds
    : {
        durationMs: Math.round(durationSec * 1000),
        speechStartMs: 0,
        speechEndMs: Math.round(durationSec * 1000),
      };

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
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new Error('synthesizeHiggsRussianVoiceover requires a non-empty outDir');
  }
  const cfg = resolveHiggsTtsConfig(options);
  const segList = Array.isArray(segments) ? segments : [];
  const absOutDir = path.resolve(outDir);
  fs.mkdirSync(absOutDir, { recursive: true });

  const results = [];
  for (const seg of segList) {
    if (!seg || typeof seg !== 'object' || !seg.id) continue;
    const segId = String(seg.id).trim();
    if (!segId || segId === '.' || segId === '..' || /[<>:"/\\|?*\0]/.test(segId)) {
      throw new Error(`Invalid voiceover segment id: "${seg.id}"`);
    }

    const rawText = String(seg.ttsText || seg.text || '').trim();
    const style = String(seg.style || options.defaultStyle || '').trim();
    const transcript = prepareHiggsTranscript(rawText);
    const samplingKey = `${cfg.maxTokens}|${cfg.temperature}|${cfg.topP}|${cfg.topK}|${cfg.seed ?? ''}`;
    const cacheKey = crypto
      .createHash('sha1')
      .update(`higgs-v3|${cfg.model}|${cfg.voice}|${cfg.refAudioPath}|${cfg.refText}|${samplingKey}|${style}|${transcript}`)
      .digest('hex')
      .slice(0, 10);

    const wavPath = path.resolve(absOutDir, `${segId}-${cacheKey}.wav`);
    const metaPath = path.resolve(absOutDir, `${segId}-${cacheKey}.json`);
    const relWav = path.relative(absOutDir, wavPath);
    if (!relWav || relWav.startsWith('..') || path.isAbsolute(relWav) || relWav.includes(path.sep)) {
      throw new Error(`Segment path escapes outDir: "${segId}"`);
    }

    if (!options.refreshTts && fs.existsSync(wavPath) && fs.existsSync(metaPath)) {
      try {
        const wavStat = fs.statSync(wavPath);
        if (wavStat.size > 44) {
          const cachedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          if (cachedMeta && Array.isArray(cachedMeta.words) && cachedMeta.durationSec > 0) {
            results.push({ ...cachedMeta, audioPath: wavPath, cached: true });
            continue;
          }
        }
      } catch {}
    }

    if (options.refreshTts && fs.existsSync(metaPath)) {
      try { fs.unlinkSync(metaPath); } catch {}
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
    const tmpMeta = `${metaPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`;
    try {
      fs.writeFileSync(tmpMeta, JSON.stringify(record, null, 2), 'utf8');
      renameWithRetrySync(tmpMeta, metaPath, {
        renameSyncImpl: options.renameSyncImpl,
        baseDelayMs: options.renameRetryDelayMs ?? 20,
      });
    } catch (err) {
      try { fs.unlinkSync(tmpMeta); } catch {}
      throw err;
    }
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
