#!/usr/bin/env node
/**
 * @file gemini-media-engine.mjs
 * @description Google Gemini API media pipeline for programmatic Russian Shorts/Reels:
 *   - Persistent brand voice via Voice Design (`POST /v1beta/voices`)
 *   - Studio expressive Russian TTS via `gemini-3.8-flash-tts` (`speech_metadata.style`)
 *   - Word-level subtitle timestamps via `gemini-3.5-transcribe` + PCM speech-bounds detection
 *   - 3-act instrumental soundtrack via `lyria-3.5` (with `lyria-3-clip-preview` fallback)
 *   - Offline fallback to `edge-tts-v2.mjs` when `GEMINI_API_KEY` is absent.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeRussianVoiceoverText,
  probeAudioDurationSec,
  stripTtsMarkersForPlainText,
  synthesizeRussianVoiceover,
} from './edge-tts-v2.mjs';
import {
  buildHiggsWeightedWordTimings,
  isHiggsTtsServerAvailable,
  prepareHiggsTranscript,
  resolveHiggsTtsConfig,
  synthesizeHiggsRussianVoiceover,
  synthesizeHiggsV3Segment,
} from './higgs-tts-local.mjs';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
let cachedWinRegistryKey;

export function resolveGeminiApiKey(explicitKey = '') {
  if (explicitKey === null) return '';
  const fromArg = typeof explicitKey === 'string' ? explicitKey.trim() : '';
  if (fromArg) return fromArg;
  const fromEnv = typeof process.env.GEMINI_API_KEY === 'string' ? process.env.GEMINI_API_KEY.trim() : '';
  if (fromEnv) return fromEnv;
  if (process.platform === 'win32' && !process.env.NODE_TEST_CONTEXT) {
    if (cachedWinRegistryKey === undefined) {
      cachedWinRegistryKey = '';
      try {
        const raw = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', 'GEMINI_API_KEY'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 3000,
          windowsHide: true,
        });
        const match = /GEMINI_API_KEY\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i.exec(raw);
        if (match && match[1]) cachedWinRegistryKey = match[1].trim();
      } catch {}
    }
    return cachedWinRegistryKey;
  }
  return '';
}

export function prepareGeminiTranscript(text = '') {
  const withoutHiggs = String(text || '').replace(/<\|[^|>]+\|>/g, ' ');
  const normalized = normalizeRussianVoiceoverText(withoutHiggs);
  return normalized
    .replace(/\s*\|\s*/g, ' <short pause> ')
    .replace(/\[pause:\s*\d+\s*ms\]/gi, ' <short pause> ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectPcmWavSpeechBoundsMs(wavBuffer) {
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
    return { durationMs: 0, speechStartMs: 0, speechEndMs: 0 };
  }
  if (wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
    return { durationMs: 0, speechStartMs: 0, speechEndMs: 0 };
  }

  let audioFormat = 1;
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
      audioFormat = wavBuffer.readUInt16LE(body) || 1;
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

  if (dataOffset < 0 || audioFormat !== 1 || bitsPerSample !== 16 || dataLength < 2) {
    return { durationMs: 0, speechStartMs: 0, speechEndMs: 0 };
  }

  const totalFrames = Math.floor(dataLength / (2 * channels));
  const durationMs = Math.round((totalFrames / sampleRate) * 1000);
  const winFrames = Math.max(1, Math.round(sampleRate * 0.01)); // 10ms RMS window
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
  return { durationMs, speechStartMs, speechEndMs: Math.min(durationMs, Math.max(speechStartMs + 120, speechEndMs)) };
}

export function extractAudioFromInteractionResponse(respJson) {
  const steps = Array.isArray(respJson?.steps) ? respJson.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const st = steps[i];
    if (st?.type !== 'model_output' && st?.type !== undefined) continue;
    const content = Array.isArray(st?.content) ? st.content : [];
    for (let j = content.length - 1; j >= 0; j--) {
      const part = content[j];
      if (part?.type === 'audio' && typeof part.data === 'string' && part.data.length > 0) {
        return {
          data: part.data,
          mimeType: typeof part.mime_type === 'string' ? part.mime_type.trim() : '',
        };
      }
    }
  }
  if (typeof respJson?.output_audio?.data === 'string' && respJson.output_audio.data.length > 0) {
    return {
      data: respJson.output_audio.data,
      mimeType: typeof respJson.output_audio.mime_type === 'string' ? respJson.output_audio.mime_type.trim() : '',
    };
  }
  return null;
}

export function extractTextFromInteractionResponse(respJson) {
  const steps = Array.isArray(respJson?.steps) ? respJson.steps : [];
  const chunks = [];
  for (const st of steps) {
    if (st?.type !== 'model_output' && st?.type !== undefined) continue;
    for (const part of Array.isArray(st?.content) ? st.content : []) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        chunks.push(part.text);
      }
    }
  }
  if (chunks.length > 0) return chunks.join('');
  return typeof respJson?.output_text === 'string' ? respJson.output_text : '';
}

function writeFileAtomic(filePath, data, encoding) {
  const absPath = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    if (encoding) {
      fs.writeFileSync(tmpPath, data, encoding);
    } else {
      fs.writeFileSync(tmpPath, data);
    }
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function isValidCachedWavFile(wavPath) {
  try {
    return fs.existsSync(wavPath) && fs.statSync(wavPath).size > 44;
  } catch {
    return false;
  }
}

function detectAudioMimeType(buf, fallback = 'audio/wav') {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return fallback;
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') {
    return 'audio/wav';
  }
  if (buf.toString('ascii', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
    return 'audio/mp3';
  }
  if (buf.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (buf.toString('ascii', 0, 4) === 'fLaC') return 'audio/flac';
  return fallback;
}

function buildWeightedFallbackTimings(text, speechStartMs, speechEndMs) {
  const clean = stripTtsMarkersForPlainText(
    String(text || '').replace(/<\|[^|>]+\|>/g, ' ').replace(/<[^>]+>/g, ' ')
  );
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const safeStart = Number.isFinite(speechStartMs) ? Math.max(0, Math.round(speechStartMs)) : 0;
  const hasValidBounds = Number.isFinite(speechEndMs) && speechEndMs > safeStart;
  const span = hasValidBounds
    ? Math.max(1, Math.round(speechEndMs) - safeStart)
    : Math.max(200, tokens.length * 320);
  const targetEnd = safeStart + span;
  const weights = tokens.map((t) => Math.max(2, t.replace(/[^\p{L}\p{N}]/gu, '').length));
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;
  let cursor = safeStart;
  return tokens.map((tok, i) => {
    const remainingEnd = targetEnd - cursor;
    const rawDur = i === tokens.length - 1
      ? Math.max(1, remainingEnd)
      : Math.max(1, Math.round((weights[i] / totalW) * span));
    const dur = Math.min(Math.max(1, remainingEnd), rawDur);
    const entry = { text: tok, offsetMs: cursor, durationMs: dur };
    cursor = Math.min(targetEnd, cursor + dur);
    return entry;
  });
}

function parseTimestampToMs(raw, { unit = 'sec' } = {}) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return unit === 'ms' ? Math.round(raw) : Math.round(raw * 1000);
  }
  const s = String(raw ?? '').trim();
  if (!s) return NaN;
  const msMatch = /^(\d+(?:\.\d+)?)ms$/i.exec(s);
  if (msMatch) return Math.round(Number(msMatch[1]));
  const secMatch = /^(\d+(?:\.\d+)?)s$/i.exec(s);
  if (secMatch) return Math.round(Number(secMatch[1]) * 1000);
  const colonMatch = /^(?:(\d+):)?(\d+):(\d+(?:[.,]\d+)?)$/.exec(s);
  if (colonMatch) {
    const h = Number(colonMatch[1] || 0);
    const m = Number(colonMatch[2] || 0);
    const sec = Number(colonMatch[3].replace(',', '.'));
    return Math.round(((h * 3600) + (m * 60) + sec) * 1000);
  }
  const num = Number(s);
  if (!Number.isFinite(num)) return NaN;
  return unit === 'ms' ? Math.round(num) : Math.round(num * 1000);
}

function resolveWordStartMs(item) {
  const secVal = item?.start_time ?? item?.startTime ?? item?.start_offset ?? item?.start;
  if (secVal !== undefined && secVal !== null) {
    return parseTimestampToMs(secVal, { unit: 'sec' });
  }
  const msVal = item?.offsetMs ?? item?.startMs;
  if (msVal !== undefined && msVal !== null) {
    return parseTimestampToMs(msVal, { unit: 'ms' });
  }
  return NaN;
}

function resolveWordEndMs(item) {
  const secVal = item?.end_time ?? item?.endTime ?? item?.end_offset ?? item?.end;
  if (secVal !== undefined && secVal !== null) {
    return parseTimestampToMs(secVal, { unit: 'sec' });
  }
  if (item?.endMs !== undefined && item?.endMs !== null) {
    return parseTimestampToMs(item.endMs, { unit: 'ms' });
  }
  return NaN;
}

export function extractWordsFromTranscribeResponse(respJson, fallbackText = '', speechBounds = null) {
  const bounds = speechBounds || { durationMs: 2500, speechStartMs: 0, speechEndMs: 2500 };
  const steps = Array.isArray(respJson?.steps) ? respJson.steps : [];
  const words = [];

  for (const st of steps) {
    for (const part of Array.isArray(st?.content) ? st.content : []) {
      const candidates = [
        ...(Array.isArray(part?.annotations) ? part.annotations : []),
        ...(Array.isArray(part?.words) ? part.words : []),
        ...(Array.isArray(part?.timestamps) ? part.timestamps : []),
      ];
      for (const item of candidates) {
        const txt = String(item?.word || item?.text || item?.token || '').trim();
        const startMs = resolveWordStartMs(item);
        const endMs = resolveWordEndMs(item);
        if (txt && Number.isFinite(startMs)) {
          const durMs = Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : Math.max(80, Number(item?.durationMs) || 180);
          words.push({ text: txt, offsetMs: startMs, durationMs: durMs });
        }
      }
      if (part?.type === 'text' && typeof part.text === 'string') {
        const trimmed = part.text.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.words) ? parsed.words : []);
            for (const item of arr) {
              const txt = String(item?.word || item?.text || '').trim();
              const startMs = resolveWordStartMs(item);
              const endMs = resolveWordEndMs(item);
              if (txt && Number.isFinite(startMs)) {
                const durMs = Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : Math.max(80, Number(item?.durationMs) || 180);
                words.push({ text: txt, offsetMs: startMs, durationMs: durMs });
              }
            }
          } catch {}
        }
      }
    }
  }

  if (words.length > 0) {
    return { source: 'gemini-3.5-transcribe', words };
  }
  return {
    source: 'pcm-weighted-alignment',
    words: buildWeightedFallbackTimings(fallbackText, bounds.speechStartMs, bounds.speechEndMs),
  };
}

async function postGeminiJson(
  endpoint,
  body,
  { apiKey, extraHeaders = {}, timeoutMs = 60000, fetchImpl = fetch, maxRetryAttempts = 2, retryBaseMs } = {}
) {
  const effectiveBaseMs = Number.isFinite(Number(retryBaseMs))
    ? Number(retryBaseMs)
    : (fetchImpl === fetch ? 8000 : 0);

  for (let attempt = 0; attempt <= maxRetryAttempts; attempt++) {
    const res = await fetchImpl(`${GEMINI_API_BASE}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawText = await res.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {}
    if (res.ok) return parsed;

    const msg = parsed?.error?.message || rawText.slice(0, 300) || `HTTP ${res.status}`;
    const isHardZeroQuota = res.status === 429 && /limit:\s*0\b/i.test(msg);
    if (res.status === 429 && !isHardZeroQuota && attempt < maxRetryAttempts) {
      if (effectiveBaseMs > 0) {
        await new Promise((r) => setTimeout(r, effectiveBaseMs * (attempt + 1)));
      }
      continue;
    }
    const err = new Error(`Gemini API ${endpoint} failed (${res.status}): ${msg}`);
    err.status = res.status;
    err.body = parsed || rawText;
    throw err;
  }
}

export async function ensureDesignedChannelVoice({
  cacheDir,
  apiKey = '',
  displayName = 'The Tunnel RU Tech Host',
  gender = 'male',
  languageCode = 'ru-RU',
  baseVoice = '',
  prompt = 'A charismatic, confident Russian software engineer and tech creator in his early 30s with a warm, studio-clean baritone, crisp articulation, and lively natural pacing without announcer stiffness.',
  fallbackVoice = 'ru-ru-concierge-1',
  fetchImpl = fetch,
} = {}) {
  const resolvedKey = resolveGeminiApiKey(apiKey);
  if (!resolvedKey) {
    throw new Error('ensureDesignedChannelVoice requires GEMINI_API_KEY');
  }
  const absCache = path.resolve(cacheDir || path.join(process.cwd(), '.cache', 'shorts-gemini'));
  fs.mkdirSync(absCache, { recursive: true });
  const profileHash = crypto
    .createHash('sha1')
    .update(`${baseVoice}|${gender}|${languageCode}|${prompt}`)
    .digest('hex')
    .slice(0, 8);
  const hashedProfilePath = path.join(absCache, `voice-profile-${profileHash}.json`);
  const profilePath = path.join(absCache, 'voice-profile.json');
  const candidatePaths = baseVoice ? [hashedProfilePath] : [hashedProfilePath, profilePath];

  for (const pPath of candidatePaths) {
    if (!fs.existsSync(pPath)) continue;
    try {
      const cached = JSON.parse(fs.readFileSync(pPath, 'utf8'));
      const matchesRequest = typeof cached?.profileHash === 'string' && cached.profileHash
        ? cached.profileHash === profileHash
        : (
            pPath === hashedProfilePath
            || (
              cached?.prompt === prompt
              && cached?.gender === gender
              && (cached?.requestedLanguageCode || cached?.languageCode) === languageCode
            )
          );
      if (!matchesRequest) continue;
      if (cached?.voiceId && cached.voiceId.startsWith('voice_')) {
        const check = await fetchImpl(`${GEMINI_API_BASE}/voices/${encodeURIComponent(cached.voiceId)}`, {
          headers: { 'x-goog-api-key': resolvedKey },
          signal: AbortSignal.timeout(10000),
        });
        const isOk = Boolean(check?.ok);
        try { await check?.body?.cancel?.(); } catch {}
        if (isOk) {
          return { ...cached, cached: true };
        }
      }
    } catch {}
  }

  const localeCandidates = baseVoice
    ? [languageCode]
    : (languageCode === 'en-US' ? ['en-US'] : [languageCode, 'en-US']);
  for (const loc of localeCandidates) {
    try {
      const voiceSpec = baseVoice
        ? {
            model: 'gemini-3.8-flash-tts',
            type: 'prompted',
            display_name: displayName,
            prompted: {
              base_voice: baseVoice,
              input: prompt,
            },
          }
        : {
            model: 'gemini-3.8-flash-tts',
            type: 'prompted',
            display_name: displayName,
            gender,
            language_code: loc,
            prompted: { input: prompt },
          };
      const created = await postGeminiJson('/voices', {
        store: true,
        voice: voiceSpec,
      }, { apiKey: resolvedKey, timeoutMs: 45000, fetchImpl });

      if (typeof created?.id === 'string' && created.id.startsWith('voice_')) {
        let sampleAudioPath = '';
        if (created.sample_audio?.data) {
          const sampleBuf = Buffer.from(created.sample_audio.data, 'base64');
          if (sampleBuf.length > 0) {
            sampleAudioPath = path.join(absCache, `voice-preview-${profileHash}.wav`);
            writeFileAtomic(sampleAudioPath, sampleBuf);
          }
        }
        const profile = {
          engine: baseVoice ? 'gemini-voice-remix' : 'gemini-voice-design',
          baseVoice: baseVoice || undefined,
          profileHash,
          gender,
          requestedLanguageCode: languageCode,
          prompt,
          voiceId: created.id,
          displayName: created.display_name || displayName,
          languageCode: loc,
          sampleAudioPath,
          createdAt: new Date().toISOString(),
        };
        const serialized = JSON.stringify(profile, null, 2);
        writeFileAtomic(hashedProfilePath, serialized, 'utf8');
        if (!baseVoice) {
          writeFileAtomic(profilePath, serialized, 'utf8');
        }
        return { ...profile, cached: false };
      }
    } catch (err) {
      if (err?.status === 401 || err?.status === 403 || err?.status === 429) {
        throw err;
      }
    }
  }

  const fallbackProfile = {
    engine: 'gemini-prebuilt-voice',
    baseVoice: baseVoice || undefined,
    voiceId: fallbackVoice || baseVoice || 'ru-ru-concierge-1',
    displayName: fallbackVoice || baseVoice || 'ru-ru-concierge-1',
    languageCode,
    sampleAudioPath: '',
    createdAt: new Date().toISOString(),
  };
  return { ...fallbackProfile, cached: false };
}

export async function synthesizeGemini38Segment({
  text = '',
  style = '',
  voiceId = 'Charon',
  outWavPath = '',
  apiKey = '',
  model = 'gemini-3.8-flash-tts',
  fetchImpl = fetch,
} = {}) {
  const resolvedKey = resolveGeminiApiKey(apiKey);
  if (!resolvedKey) throw new Error('synthesizeGemini38Segment requires GEMINI_API_KEY');
  if (!String(text || '').trim() || !String(outWavPath || '').trim()) {
    throw new Error('synthesizeGemini38Segment requires non-empty text and outWavPath');
  }

  const transcript = prepareGeminiTranscript(text);
  const contentItem = {
    type: 'text',
    text: transcript,
    ...(style ? { annotations: [{ type: 'speech_metadata', style }] } : {}),
  };

  const basePayload = {
    model,
    store: false,
    input: [{ type: 'user_input', content: [contentItem] }],
    response_format: { type: 'audio' },
    generation_config: {
      speech_config: [{ voice: voiceId }],
    },
  };

  let resp;
  try {
    resp = await postGeminiJson('/interactions', basePayload, { apiKey: resolvedKey, timeoutMs: 60000, fetchImpl });
  } catch (err) {
    if (err?.status === 400) {
      const { store: _drop, ...withoutStore } = basePayload;
      resp = await postGeminiJson('/interactions', withoutStore, { apiKey: resolvedKey, timeoutMs: 60000, fetchImpl });
    } else {
      throw err;
    }
  }

  const audio = extractAudioFromInteractionResponse(resp);
  if (!audio?.data) {
    throw new Error(`Gemini TTS (${model}) returned no audio block`);
  }
  const wavBuf = Buffer.from(audio.data, 'base64');
  if (wavBuf.length === 0) {
    throw new Error(`Gemini TTS (${model}) returned empty decoded audio`);
  }
  writeFileAtomic(outWavPath, wavBuf);

  const rawBounds = detectPcmWavSpeechBoundsMs(wavBuf);
  let durationSec = rawBounds.durationMs > 0 ? rawBounds.durationMs / 1000 : 0;
  if (durationSec <= 0) {
    try { durationSec = probeAudioDurationSec(outWavPath); } catch {}
  }
  const bounds = rawBounds.durationMs > 0
    ? rawBounds
    : (durationSec > 0
        ? {
            durationMs: Math.round(durationSec * 1000),
            speechStartMs: 0,
            speechEndMs: Math.round(durationSec * 1000),
          }
        : rawBounds);
  const resolvedMimeType = audio.mimeType || detectAudioMimeType(wavBuf);

  return {
    engine: model,
    voiceId,
    audioPath: outWavPath,
    mimeType: resolvedMimeType,
    transcript,
    durationSec,
    speechStartMs: bounds.speechStartMs,
    speechEndMs: bounds.speechEndMs,
    bytes: wavBuf.length,
  };
}

export async function transcribeGeminiWordTimings({
  wavPath = '',
  fallbackText = '',
  speechBounds = null,
  mimeType = '',
  apiKey = '',
  fetchImpl = fetch,
} = {}) {
  const resolvedKey = resolveGeminiApiKey(apiKey);
  const wavBuf = fs.readFileSync(wavPath);
  const detectedMimeType = mimeType || detectAudioMimeType(wavBuf);
  let bounds = speechBounds || detectPcmWavSpeechBoundsMs(wavBuf);
  if ((!bounds || bounds.durationMs <= 0 || bounds.speechEndMs <= bounds.speechStartMs) && wavPath) {
    let probedSec = 0;
    try { probedSec = probeAudioDurationSec(wavPath); } catch {}
    if (probedSec > 0) {
      const durMs = Math.round(probedSec * 1000);
      bounds = { durationMs: durMs, speechStartMs: 0, speechEndMs: durMs };
    }
  }
  if (!resolvedKey) {
    return {
      source: 'pcm-weighted-alignment',
      transcriptText: stripTtsMarkersForPlainText(fallbackText),
      words: buildWeightedFallbackTimings(fallbackText, bounds.speechStartMs, bounds.speechEndMs),
    };
  }

  try {
    const resp = await postGeminiJson('/interactions', {
      model: 'gemini-3.5-transcribe',
      store: false,
      input: [{
        type: 'user_input',
        content: [{
          type: 'audio',
          data: wavBuf.toString('base64'),
          mime_type: detectedMimeType,
        }],
      }],
      generation_config: {
        transcription_config: {
          language_codes: ['ru-RU'],
          mode: {
            type: 'verbatim',
            timestamp_granularities: ['word'],
          },
        },
      },
    }, { apiKey: resolvedKey, timeoutMs: 45000, fetchImpl });

    const parsed = extractWordsFromTranscribeResponse(resp, fallbackText, bounds);
    return {
      source: parsed.source,
      transcriptText: extractTextFromInteractionResponse(resp),
      words: parsed.words,
      rawSteps: resp?.steps || null,
    };
  } catch {
    return {
      source: 'pcm-weighted-alignment',
      transcriptText: stripTtsMarkersForPlainText(fallbackText),
      words: buildWeightedFallbackTimings(fallbackText, bounds.speechStartMs, bounds.speechEndMs),
    };
  }
}

function getLyriaErrorPriority(err) {
  const status = err?.status;
  if (status === 401) return 5;
  if (status === 429) return 4;
  if (status === 403) return 3;
  if (typeof status === 'number' && status >= 500) return 2;
  if (typeof status === 'number' && status > 0) return 1;
  return 0;
}

export async function generateLyriaSoundtrack({
  outMp3Path = '',
  prompt = '',
  apiKey = '',
  preferClip = false,
  refresh = false,
  allowProceduralFallback = false,
  fetchImpl = fetch,
} = {}) {
  if (!String(outMp3Path || '').trim()) {
    throw new Error('generateLyriaSoundtrack requires outMp3Path');
  }
  const absOut = path.resolve(outMp3Path);
  if (!refresh && fs.existsSync(absOut) && fs.statSync(absOut).size > 4096) {
    return {
      ok: true,
      model: 'cached-lyria',
      audioPath: absOut,
      bytes: fs.statSync(absOut).size,
      cached: true,
    };
  }

  const resolvedKey = resolveGeminiApiKey(apiKey);
  if (!resolvedKey) {
    if (allowProceduralFallback) {
      return { ok: false, fallbackRequired: true, status: 401, reason: 'missing_gemini_api_key' };
    }
    throw new Error('generateLyriaSoundtrack requires GEMINI_API_KEY');
  }

  const models = preferClip ? ['lyria-3-clip-preview', 'lyria-3.5'] : ['lyria-3.5', 'lyria-3-clip-preview'];
  let primaryErr = null;
  let sawEmptyAudio = false;
  for (const model of models) {
    try {
      const resp = await postGeminiJson('/interactions', {
        model,
        input: prompt,
      }, {
        apiKey: resolvedKey,
        extraHeaders: { 'Api-Revision': '2026-05-20' },
        timeoutMs: 90000,
        fetchImpl,
      });
      const audio = extractAudioFromInteractionResponse(resp);
      if (audio?.data) {
        const buf = Buffer.from(audio.data, 'base64');
        if (buf.length > 0) {
          writeFileAtomic(absOut, buf);
          return {
            ok: true,
            model,
            audioPath: absOut,
            mimeType: audio.mimeType || detectAudioMimeType(buf, 'audio/mp3'),
            bytes: buf.length,
            cached: false,
          };
        }
      }
      sawEmptyAudio = true;
    } catch (err) {
      if (!primaryErr || getLyriaErrorPriority(err) > getLyriaErrorPriority(primaryErr)) {
        primaryErr = err;
      }
    }
  }
  if (allowProceduralFallback && primaryErr?.status !== 401) {
    if (!primaryErr && sawEmptyAudio) {
      return {
        ok: false,
        fallbackRequired: true,
        status: 502,
        reason: 'lyria_no_audio',
      };
    }
    return {
      ok: false,
      fallbackRequired: true,
      status: primaryErr?.status ?? 502,
      reason: primaryErr?.message || 'lyria_unavailable',
    };
  }
  if (!primaryErr && sawEmptyAudio) {
    const emptyErr = new Error('Lyria soundtrack returned no audio');
    emptyErr.status = 502;
    emptyErr.reason = 'lyria_no_audio';
    throw emptyErr;
  }
  throw primaryErr || new Error('Lyria soundtrack generation failed');
}

function sanitizeTextForEdgeFallback(text = '') {
  return String(text || '')
    .replace(/<\|[^|>]+\|>/g, ' ')
    .replace(/<\s*(?:breath|short\s+pause)\s*\/?>/gi, ' [pause:140ms] ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeSegmentsForEdgeFallback(segments) {
  return (Array.isArray(segments) ? segments : []).map((seg) => {
    if (!seg || typeof seg !== 'object') return seg;
    return {
      ...seg,
      ...(typeof seg.ttsText === 'string' ? { ttsText: sanitizeTextForEdgeFallback(seg.ttsText) } : {}),
      ...(typeof seg.text === 'string' ? { text: sanitizeTextForEdgeFallback(seg.text) } : {}),
    };
  });
}

function buildHiggsOptions(options = {}) {
  const higgsOpts = { ...options };
  if (options.higgsVoice) {
    higgsOpts.voice = options.higgsVoice;
  } else {
    delete higgsOpts.voice;
  }
  return higgsOpts;
}

export async function synthesizeStudioRussianVoiceover(segments, outDir, rawOpts = {}) {
  const options = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new Error('synthesizeStudioRussianVoiceover requires a non-empty outDir');
  }
  const fetchImpl = options.fetchImpl || fetch;
  const higgsOptions = buildHiggsOptions(options);
  const higgsCfg = resolveHiggsTtsConfig(higgsOptions);
  if (higgsCfg.provider === 'edge') {
    return synthesizeRussianVoiceover(sanitizeSegmentsForEdgeFallback(segments), outDir, options);
  }
  const allowLocalHiggs = higgsCfg.provider === 'higgs'
    || !options.fetchImpl
    || options.fetchImpl === fetch
    || options.enableLocalHiggs === true;

  if (allowLocalHiggs) {
    const shouldTryHiggs = higgsCfg.provider === 'higgs'
      || (higgsCfg.provider === 'auto' && await isHiggsTtsServerAvailable({ ...higgsOptions, fetchImpl }));
    if (shouldTryHiggs) {
      try {
        return await synthesizeHiggsRussianVoiceover(segments, outDir, { ...higgsOptions, fetchImpl });
      } catch (err) {
        if (higgsCfg.provider === 'higgs') throw err;
        console.warn(`[TTS] Higgs Audio v3 недоступен (${err.message}), откат на Gemini/Edge.`);
      }
    }
  }

  const apiKey = resolveGeminiApiKey(options.apiKey);
  if (!apiKey) {
    return synthesizeRussianVoiceover(sanitizeSegmentsForEdgeFallback(segments), outDir, options);
  }

  const segList = Array.isArray(segments) ? segments : [];
  const absOutDir = path.resolve(outDir);
  for (const seg of segList) {
    if (!seg || typeof seg !== 'object' || !seg.id) continue;
    const segId = String(seg.id).trim();
    if (!segId || segId === '.' || segId === '..' || /[<>:"/\\|?*\0]/.test(segId)) {
      throw new Error(`Invalid voiceover segment id: "${seg.id}"`);
    }
    const probeWav = path.resolve(absOutDir, `${segId}-0000000000.wav`);
    const relProbe = path.relative(absOutDir, probeWav);
    if (!relProbe || relProbe.startsWith('..') || path.isAbsolute(relProbe) || relProbe.includes(path.sep)) {
      throw new Error(`Segment path escapes outDir: "${segId}"`);
    }
  }
  fs.mkdirSync(absOutDir, { recursive: true });
  const pacingDelayMs = Number.isFinite(Number(options.pacingDelayMs))
    ? Math.max(0, Number(options.pacingDelayMs))
    : (fetchImpl === fetch ? 650 : 0);

  const voiceProfile = options.voiceId
    ? { voiceId: options.voiceId, engine: 'explicit-voice' }
    : await ensureDesignedChannelVoice({
        cacheDir: absOutDir,
        apiKey,
        displayName: options.voiceDisplayName,
        gender: options.voiceGender,
        languageCode: options.voiceLanguageCode || 'ru-RU',
        prompt: options.voicePrompt,
        fetchImpl,
      });

  const results = [];
  let uncachedNetworkCalls = 0;
  for (const seg of segList) {
    if (!seg || typeof seg !== 'object' || !seg.id) continue;
    const segId = String(seg.id).trim();
    if (!segId || segId === '.' || segId === '..' || /[<>:"/\\|?*\0]/.test(segId)) {
      throw new Error(`Invalid voiceover segment id: "${seg.id}"`);
    }
    const rawText = String(seg.ttsText || seg.text || '').trim();
    const style = String(seg.style || options.defaultStyle || '').trim();
    const transcript = prepareGeminiTranscript(rawText);
    const ttsModel = options.ttsModel || 'gemini-3.8-flash-tts';
    const cacheKey = crypto
      .createHash('sha1')
      .update(`${voiceProfile.voiceId}|${ttsModel}|${transcript}|${style}`)
      .digest('hex')
      .slice(0, 10);

    const wavPath = path.resolve(absOutDir, `${segId}-${cacheKey}.wav`);
    const metaPath = path.resolve(absOutDir, `${segId}-${cacheKey}.json`);
    const relWav = path.relative(absOutDir, wavPath);
    if (!relWav || relWav.startsWith('..') || path.isAbsolute(relWav) || relWav.includes(path.sep)) {
      throw new Error(`Segment path escapes outDir: "${segId}"`);
    }

    if (!options.refreshTts && isValidCachedWavFile(wavPath) && fs.existsSync(metaPath)) {
      try {
        const cachedMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (cachedMeta && Array.isArray(cachedMeta.words) && cachedMeta.durationSec > 0) {
          results.push({
            ...cachedMeta,
            displayText: seg.displayText || seg.text || cachedMeta.displayText,
            audioPath: wavPath,
            cached: true,
          });
          continue;
        }
      } catch {}
    }

    if (options.refreshTts && fs.existsSync(metaPath)) {
      try { fs.unlinkSync(metaPath); } catch {}
    }

    if (uncachedNetworkCalls > 0 && pacingDelayMs > 0) {
      await new Promise((r) => setTimeout(r, pacingDelayMs));
    }
    uncachedNetworkCalls++;

    const synth = await synthesizeGemini38Segment({
      text: rawText,
      style,
      voiceId: voiceProfile.voiceId,
      outWavPath: wavPath,
      apiKey,
      model: ttsModel,
      fetchImpl,
    });

    if (pacingDelayMs > 0) {
      await new Promise((r) => setTimeout(r, pacingDelayMs));
    }

    const tr = await transcribeGeminiWordTimings({
      wavPath,
      fallbackText: rawText,
      mimeType: synth.mimeType,
      speechBounds: {
        durationMs: Math.round(synth.durationSec * 1000),
        speechStartMs: synth.speechStartMs,
        speechEndMs: synth.speechEndMs,
      },
      apiKey,
      fetchImpl,
    });

    const record = {
      id: segId,
      displayText: seg.displayText || seg.text,
      ttsText: rawText,
      transcript: synth.transcript,
      style,
      engine: synth.engine,
      voiceId: voiceProfile.voiceId,
      voiceEngine: voiceProfile.engine,
      audioPath: wavPath,
      durationSec: synth.durationSec,
      speechStartMs: synth.speechStartMs,
      speechEndMs: synth.speechEndMs,
      wordTimingSource: tr.source,
      words: tr.words,
      bytes: synth.bytes,
    };
    writeFileAtomic(metaPath, JSON.stringify(record, null, 2), 'utf8');
    results.push({ ...record, cached: false });
  }

  return results;
}

function normalizeRussianWordStem(token = '') {
  return String(token || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function extractPlainSpokenTokens(rawText = '') {
  const clean = stripTtsMarkersForPlainText(
    String(rawText || '').replace(/<\|[^|>]+\|>/g, ' ').replace(/<[^>]+>/g, ' ')
  );
  return clean.split(/\s+/).filter((t) => normalizeRussianWordStem(t).length > 0);
}

function buildProportionalTimeSlices(segmentTexts, segTokensList, speechStart, speechEnd) {
  const segCount = segmentTexts.length;
  const weights = segTokensList.map((t) => Math.max(1, t.length));
  const totalW = Math.max(1, weights.reduce((a, b) => a + b, 0));
  const safeStart = Math.max(0, Math.round(speechStart));
  const safeEnd = Math.max(safeStart, Math.round(speechEnd));
  const totalSpan = safeEnd - safeStart;
  let cur = safeStart;
  let cumW = 0;
  return segTokensList.map((_, i) => {
    cumW += weights[i];
    const start = cur;
    const end = i === segCount - 1
      ? safeEnd
      : Math.max(start, Math.min(safeEnd, Math.round(safeStart + (cumW / totalW) * totalSpan)));
    cur = end;
    return { start, end };
  });
}

/**
 * Aligns continuous word timestamps from one unbroken studio monologue take back onto
 * ordered script segments using monotonic stem matching and proportional guards.
 */
export function alignMonologueWordsToSegments(transcribedWords = [], segmentTexts = [], bounds = null) {
  const segCount = Array.isArray(segmentTexts) ? segmentTexts.length : 0;
  if (segCount === 0) return [];

  const allWords = Array.isArray(transcribedWords)
    ? transcribedWords
        .filter((w) => w && typeof w.text === 'string' && Number.isFinite(w.offsetMs))
        .map((w) => ({
          ...w,
          durationMs: Number.isFinite(Number(w.durationMs)) && Number(w.durationMs) > 0
            ? Math.round(Number(w.durationMs))
            : 180,
        }))
        .sort((a, b) => a.offsetMs - b.offsetMs)
    : [];
  const segTokensList = segmentTexts.map((txt) => extractPlainSpokenTokens(txt));
  const totalSegTokens = Math.max(1, segTokensList.reduce((acc, arr) => acc + arr.length, 0));

  const speechStart = Number.isFinite(bounds?.speechStartMs) ? bounds.speechStartMs : (allWords[0]?.offsetMs ?? 0);
  const lastWordEnd = allWords.length > 0
    ? allWords[allWords.length - 1].offsetMs + Math.max(0, Number(allWords[allWords.length - 1].durationMs) || 0)
    : speechStart + 18000;
  const rawSpeechEnd = Number.isFinite(bounds?.speechEndMs)
    ? bounds.speechEndMs
    : lastWordEnd;
  const speechEnd = Math.max(speechStart, rawSpeechEnd);

  if (allWords.length === 0) {
    const windows = buildProportionalTimeSlices(segmentTexts, segTokensList, speechStart, speechEnd);
    return windows.map(({ start, end }, i) => {
      const slice = end > start ? buildWeightedFallbackTimings(segmentTexts[i], start, end) : [];
      return { speechStartMs: start, speechEndMs: end, words: slice };
    });
  }

  if (allWords.length < segCount) {
    const effectiveEnd = Math.max(speechEnd, lastWordEnd);
    const windows = buildProportionalTimeSlices(segmentTexts, segTokensList, speechStart, effectiveEnd);
    let wIdx = 0;
    return windows.map(({ start, end }, i) => {
      const bucket = [];
      while (wIdx < allWords.length) {
        const w = allWords[wIdx];
        if (i === segCount - 1 || w.offsetMs < end || (end === start && w.offsetMs <= end)) {
          bucket.push(w);
          wIdx++;
        } else {
          break;
        }
      }
      return { speechStartMs: start, speechEndMs: end, words: bucket };
    });
  }

  const normTranscribed = allWords.map((w) => normalizeRussianWordStem(w.text));
  const aligned = [];
  let cursor = 0;
  let cumTokens = 0;

  for (let i = 0; i < segCount; i++) {
    const segTokens = segTokensList[i];
    cumTokens += segTokens.length;

    if (i === segCount - 1) {
      const slice = allWords.slice(cursor);
      const prevEnd = aligned[i - 1]?.speechEndMs ?? speechStart;
      const startMs = i === 0
        ? Math.min(slice[0]?.offsetMs ?? speechStart, speechStart)
        : Math.max(prevEnd, slice[0]?.offsetMs ?? prevEnd);
      const lastW = slice[slice.length - 1];
      const endMs = Math.max(startMs, lastW ? lastW.offsetMs + Math.max(100, Number(lastW.durationMs) || 100) : startMs, speechEnd);
      aligned.push({ speechStartMs: startMs, speechEndMs: endMs, words: slice });
      break;
    }

    const remainingSegs = segCount - 1 - i;
    const maxEnd = Math.max(cursor + 1, allWords.length - remainingSegs);
    const expectedEnd = Math.min(
      maxEnd,
      Math.max(cursor + 1, Math.round((cumTokens / totalSegTokens) * allWords.length))
    );

    const targetLastStem = normalizeRussianWordStem(segTokens[segTokens.length - 1] || '');
    const nextFirstStem = normalizeRussianWordStem(segTokensList[i + 1]?.[0] || '');

    let bestIdx = expectedEnd;
    let bestScore = -1;
    const winStart = Math.max(cursor + 1, expectedEnd - 3);
    const winEnd = Math.min(maxEnd, expectedEnd + 3);
    for (let cand = winStart; cand <= winEnd; cand++) {
      let score = 0;
      const prevStem = normTranscribed[cand - 1] || '';
      const nextStem = normTranscribed[cand] || '';
      if (targetLastStem && prevStem && (prevStem === targetLastStem || prevStem.slice(0, 4) === targetLastStem.slice(0, 4))) {
        score += 3;
      }
      if (nextFirstStem && nextStem && (nextStem === nextFirstStem || nextStem.slice(0, 4) === nextFirstStem.slice(0, 4))) {
        score += 4;
      }
      if (score > bestScore || (score === bestScore && Math.abs(cand - expectedEnd) < Math.abs(bestIdx - expectedEnd))) {
        bestScore = score;
        bestIdx = cand;
      }
    }

    const slice = allWords.slice(cursor, bestIdx);
    const prevEnd = aligned[i - 1]?.speechEndMs ?? speechStart;
    const startMs = i === 0
      ? Math.min(slice[0]?.offsetMs ?? speechStart, speechStart)
      : Math.max(prevEnd, slice[0]?.offsetMs ?? prevEnd);
    const lastW = slice[slice.length - 1];
    const endMs = Math.max(startMs, lastW ? lastW.offsetMs + Math.max(90, Number(lastW.durationMs) || 90) : startMs);
    aligned.push({ speechStartMs: startMs, speechEndMs: endMs, words: slice });
    cursor = bestIdx;
  }

  return aligned;
}

/**
 * Generates one unbroken single-take Russian studio monologue via Gemini 3.8 TTS +
 * Voice Remixing over a native ru-RU voice, aligns words back to segments via
 * Gemini 3.5 Transcribe, and preserves continuous natural human breathing & cadence.
 */
export async function synthesizeSingleTakeRussianMonologue(segments, outDir, rawOpts = {}) {
  const options = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new Error('synthesizeSingleTakeRussianMonologue requires a non-empty outDir');
  }
  const fetchImpl = options.fetchImpl || fetch;
  const segList = (Array.isArray(segments) ? segments : []).filter((s) => s && typeof s === 'object' && s.id);
  if (segList.length === 0) return [];
  const absOutDir = path.resolve(outDir);
  fs.mkdirSync(absOutDir, { recursive: true });

  const higgsOptions = buildHiggsOptions(options);
  const higgsCfg = resolveHiggsTtsConfig(higgsOptions);
  if (higgsCfg.provider === 'edge') {
    return synthesizeRussianVoiceover(sanitizeSegmentsForEdgeFallback(segments), outDir, options);
  }
  const allowLocalHiggs = higgsCfg.provider === 'higgs'
    || !options.fetchImpl
    || options.fetchImpl === fetch
    || options.enableLocalHiggs === true;
  if (allowLocalHiggs) {
    const shouldTryHiggs = higgsCfg.provider === 'higgs'
      || (higgsCfg.provider === 'auto' && await isHiggsTtsServerAvailable({ ...higgsOptions, fetchImpl }));
    if (shouldTryHiggs) {
      try {
        const normalizedSegments = segList.map((seg) => prepareHiggsTranscript(seg.ttsText || seg.text || ''));
        const fullTranscript = normalizedSegments.join(' ').replace(/\s+/g, ' ').trim();
        const monologueStyle = String(options.monologueStyle || options.defaultStyle || 'energetic friendly conversational podcast').trim();
        const segmentSignature = segList.map((s, i) => `${String(s.id).trim()}:${normalizedSegments[i]}`).join('\n');
        const cacheKey = crypto
          .createHash('sha1')
          .update(
            `single-take-higgs-v3|${higgsCfg.model}|${higgsCfg.voice}|${higgsCfg.refAudioPath}|${higgsCfg.refText}|${higgsCfg.maxTokens}|${higgsCfg.temperature}|${higgsCfg.topP}|${higgsCfg.topK}|${higgsCfg.seed ?? ''}|${monologueStyle}|${segmentSignature}`
          )
          .digest('hex')
          .slice(0, 12);
        const wavPath = path.join(absOutDir, `monologue-higgs-${cacheKey}.wav`);
        const metaPath = path.join(absOutDir, `monologue-higgs-${cacheKey}.json`);

        if (!options.refreshTts && isValidCachedWavFile(wavPath) && fs.existsSync(metaPath)) {
          try {
            const cached = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            if (
              Array.isArray(cached)
              && cached.length === segList.length
              && cached.every((c) => c && c.durationSec > 0 && Array.isArray(c.words))
            ) {
              return cached.map((item, i) => ({
                ...item,
                displayText: segList[i]?.displayText || segList[i]?.text || item.displayText,
                audioPath: wavPath,
                cached: true,
              }));
            }
          } catch {}
        }

        if (options.refreshTts && fs.existsSync(metaPath)) {
          try { fs.unlinkSync(metaPath); } catch {}
        }

        const synth = await synthesizeHiggsV3Segment({
          ...higgsOptions,
          text: fullTranscript,
          style: monologueStyle,
          outWavPath: wavPath,
          fetchImpl,
        });

        const monoWords = buildHiggsWeightedWordTimings(fullTranscript, synth.speechStartMs, synth.speechEndMs);
        const perSegment = alignMonologueWordsToSegments(
          monoWords,
          normalizedSegments,
          {
            durationMs: Math.round(synth.durationSec * 1000),
            speechStartMs: synth.speechStartMs,
            speechEndMs: synth.speechEndMs,
          }
        );

        const records = segList.map((seg, i) => {
          const al = perSegment[i] || { speechStartMs: synth.speechStartMs, speechEndMs: synth.speechEndMs, words: [] };
          return {
            id: String(seg.id).trim(),
            singleTake: true,
            displayText: seg.displayText || seg.text,
            ttsText: String(seg.ttsText || seg.text || '').trim(),
            transcript: normalizedSegments[i],
            style: monologueStyle,
            engine: synth.engine,
            voiceId: higgsCfg.voice,
            voiceEngine: higgsCfg.refAudioPath ? 'higgs-voice-clone' : 'higgs-local',
            audioPath: wavPath,
            durationSec: synth.durationSec,
            monologueDurationSec: synth.durationSec,
            monologueSpeechStartMs: synth.speechStartMs,
            monologueSpeechEndMs: synth.speechEndMs,
            speechStartMs: al.speechStartMs,
            speechEndMs: al.speechEndMs,
            wordTimingSource: 'pcm-weighted-alignment',
            words: al.words,
            bytes: synth.bytes,
          };
        });

        writeFileAtomic(metaPath, JSON.stringify(records, null, 2), 'utf8');
        return records.map((r) => ({ ...r, cached: false }));
      } catch (err) {
        if (higgsCfg.provider === 'higgs') throw err;
        console.warn(`[TTS] Higgs Audio v3 monologue недоступен (${err.message}), откат на Gemini/Edge.`);
      }
    }
  }

  const apiKey = resolveGeminiApiKey(options.apiKey);
  if (!apiKey) {
    return synthesizeRussianVoiceover(sanitizeSegmentsForEdgeFallback(segments), outDir, options);
  }
  const pacingDelayMs = Number.isFinite(Number(options.pacingDelayMs))
    ? Math.max(0, Number(options.pacingDelayMs))
    : (fetchImpl === fetch ? 650 : 0);

  const baseVoice = options.baseVoice ?? 'ru-ru-concierge-1';
  const voiceProfile = options.voiceId
    ? { voiceId: options.voiceId, engine: 'explicit-voice', baseVoice }
    : await ensureDesignedChannelVoice({
        cacheDir: absOutDir,
        apiKey,
        baseVoice,
        displayName: options.voiceDisplayName || 'Tunnel RU Natural Podcaster',
        gender: options.voiceGender || 'male',
        languageCode: options.voiceLanguageCode || 'ru-RU',
        prompt: options.voicePrompt || 'Make the voice sound like a 32-year-old native Russian software developer speaking casually into a warm studio podcast microphone. Lively natural conversational flow, relaxed human cadence, natural breaths, zero TV-announcer stiffness.',
        fallbackVoice: baseVoice || 'ru-ru-concierge-1',
        fetchImpl,
      });

  const normalizedSegments = segList.map((seg) => prepareGeminiTranscript(seg.ttsText || seg.text || ''));
  const fullTranscript = normalizedSegments.join(' ').replace(/\s+/g, ' ').trim();
  const monologueStyle = String(options.monologueStyle || options.defaultStyle || 'energetic friendly conversational podcast').trim();
  const ttsModel = options.ttsModel || 'gemini-3.8-flash-tts';
  const segmentSignature = segList.map((s, i) => `${String(s.id).trim()}:${normalizedSegments[i]}`).join('\n');

  const cacheKey = crypto
    .createHash('sha1')
    .update(`single-take-v2|${voiceProfile.voiceId}|${ttsModel}|${monologueStyle}|${segmentSignature}`)
    .digest('hex')
    .slice(0, 12);
  const wavPath = path.join(absOutDir, `monologue-${cacheKey}.wav`);
  const metaPath = path.join(absOutDir, `monologue-${cacheKey}.json`);

  if (!options.refreshTts && isValidCachedWavFile(wavPath) && fs.existsSync(metaPath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (
        Array.isArray(cached)
        && cached.length === segList.length
        && cached.every((c) => c && c.durationSec > 0 && Array.isArray(c.words))
      ) {
        return cached.map((item, i) => ({
          ...item,
          displayText: segList[i]?.displayText || segList[i]?.text || item.displayText,
          audioPath: wavPath,
          cached: true,
        }));
      }
    } catch {}
  }

  if (options.refreshTts && fs.existsSync(metaPath)) {
    try { fs.unlinkSync(metaPath); } catch {}
  }

  const synth = await synthesizeGemini38Segment({
    text: fullTranscript,
    style: monologueStyle,
    voiceId: voiceProfile.voiceId,
    outWavPath: wavPath,
    apiKey,
    model: ttsModel,
    fetchImpl,
  });

  if (pacingDelayMs > 0) {
    await new Promise((r) => setTimeout(r, pacingDelayMs));
  }

  const tr = await transcribeGeminiWordTimings({
    wavPath,
    fallbackText: fullTranscript,
    mimeType: synth.mimeType,
    speechBounds: {
      durationMs: Math.round(synth.durationSec * 1000),
      speechStartMs: synth.speechStartMs,
      speechEndMs: synth.speechEndMs,
    },
    apiKey,
    fetchImpl,
  });

  const perSegment = alignMonologueWordsToSegments(
    tr.words,
    normalizedSegments,
    {
      durationMs: Math.round(synth.durationSec * 1000),
      speechStartMs: synth.speechStartMs,
      speechEndMs: synth.speechEndMs,
    }
  );

  const records = segList.map((seg, i) => {
    const al = perSegment[i] || { speechStartMs: synth.speechStartMs, speechEndMs: synth.speechEndMs, words: [] };
    return {
      id: String(seg.id).trim(),
      singleTake: true,
      displayText: seg.displayText || seg.text,
      ttsText: String(seg.ttsText || seg.text || '').trim(),
      transcript: normalizedSegments[i],
      style: monologueStyle,
      engine: synth.engine,
      voiceId: voiceProfile.voiceId,
      voiceEngine: voiceProfile.engine,
      audioPath: wavPath,
      durationSec: synth.durationSec,
      monologueDurationSec: synth.durationSec,
      monologueSpeechStartMs: synth.speechStartMs,
      monologueSpeechEndMs: synth.speechEndMs,
      speechStartMs: al.speechStartMs,
      speechEndMs: al.speechEndMs,
      wordTimingSource: tr.source,
      words: al.words,
      bytes: synth.bytes,
    };
  });

  writeFileAtomic(metaPath, JSON.stringify(records, null, 2), 'utf8');
  return records.map((r) => ({ ...r, cached: false }));
}
