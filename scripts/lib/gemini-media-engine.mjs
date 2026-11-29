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
  const normalized = normalizeRussianVoiceoverText(text);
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
  return { durationMs, speechStartMs, speechEndMs: Math.max(speechStartMs + 120, speechEndMs) };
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
        return { data: part.data, mimeType: part.mime_type || 'audio/wav' };
      }
    }
  }
  if (typeof respJson?.output_audio?.data === 'string' && respJson.output_audio.data.length > 0) {
    return {
      data: respJson.output_audio.data,
      mimeType: respJson.output_audio.mime_type || 'audio/wav',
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

function buildWeightedFallbackTimings(text, speechStartMs, speechEndMs) {
  const clean = stripTtsMarkersForPlainText(String(text || '').replace(/<[^>]+>/g, ' '));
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

function parseTimestampToMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1000 ? Math.round(raw) : Math.round(raw * 1000);
  }
  const s = String(raw || '').trim();
  if (!s) return NaN;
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
  return Number.isFinite(num) ? Math.round(num * 1000) : NaN;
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
        const startMs = parseTimestampToMs(item?.start_time ?? item?.startTime ?? item?.start_offset ?? item?.offsetMs ?? item?.start);
        const endMs = parseTimestampToMs(item?.end_time ?? item?.endTime ?? item?.end_offset ?? item?.end);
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
              const startMs = parseTimestampToMs(item?.start ?? item?.start_time ?? item?.startTime ?? item?.offsetMs);
              const endMs = parseTimestampToMs(item?.end ?? item?.end_time ?? item?.endTime);
              if (txt && Number.isFinite(startMs)) {
                const durMs = Number.isFinite(endMs) && endMs > startMs ? endMs - startMs : 180;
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
    .update(`${baseVoice}|${languageCode}|${prompt}`)
    .digest('hex')
    .slice(0, 8);
  const hashedProfilePath = path.join(absCache, `voice-profile-${profileHash}.json`);
  const profilePath = path.join(absCache, 'voice-profile.json');
  const candidatePaths = baseVoice ? [hashedProfilePath] : [hashedProfilePath, profilePath];

  for (const pPath of candidatePaths) {
    if (!fs.existsSync(pPath)) continue;
    try {
      const cached = JSON.parse(fs.readFileSync(pPath, 'utf8'));
      if (cached?.voiceId && cached.voiceId.startsWith('voice_')) {
        const check = await fetchImpl(`${GEMINI_API_BASE}/voices/${encodeURIComponent(cached.voiceId)}`, {
          headers: { 'x-goog-api-key': resolvedKey },
          signal: AbortSignal.timeout(10000),
        });
        if (check.ok) {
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

      if (created?.id) {
        let sampleAudioPath = '';
        if (created.sample_audio?.data) {
          sampleAudioPath = path.join(absCache, `voice-preview-${profileHash}.wav`);
          fs.writeFileSync(sampleAudioPath, Buffer.from(created.sample_audio.data, 'base64'));
        }
        const profile = {
          engine: baseVoice ? 'gemini-voice-remix' : 'gemini-voice-design',
          baseVoice: baseVoice || undefined,
          voiceId: created.id,
          displayName: created.display_name || displayName,
          languageCode: loc,
          sampleAudioPath,
          createdAt: new Date().toISOString(),
        };
        const serialized = JSON.stringify(profile, null, 2);
        fs.writeFileSync(hashedProfilePath, serialized, 'utf8');
        fs.writeFileSync(profilePath, serialized, 'utf8');
        return { ...profile, cached: false };
      }
    } catch {}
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
  const serializedFallback = JSON.stringify(fallbackProfile, null, 2);
  fs.writeFileSync(hashedProfilePath, serializedFallback, 'utf8');
  fs.writeFileSync(profilePath, serializedFallback, 'utf8');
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
  fs.mkdirSync(path.dirname(path.resolve(outWavPath)), { recursive: true });
  fs.writeFileSync(outWavPath, wavBuf);

  const bounds = detectPcmWavSpeechBoundsMs(wavBuf);
  let durationSec = bounds.durationMs > 0 ? bounds.durationMs / 1000 : 0;
  if (durationSec <= 0) {
    try { durationSec = probeAudioDurationSec(outWavPath); } catch {}
  }

  return {
    engine: model,
    voiceId,
    audioPath: outWavPath,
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
  apiKey = '',
  fetchImpl = fetch,
} = {}) {
  const resolvedKey = resolveGeminiApiKey(apiKey);
  const wavBuf = fs.readFileSync(wavPath);
  const bounds = speechBounds || detectPcmWavSpeechBoundsMs(wavBuf);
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
          mime_type: 'audio/wav',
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
  let lastErr = null;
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
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        fs.writeFileSync(absOut, buf);
        return {
          ok: true,
          model,
          audioPath: absOut,
          mimeType: audio.mimeType || 'audio/mp3',
          bytes: buf.length,
          cached: false,
        };
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (allowProceduralFallback && (lastErr?.status === 429 || lastErr?.status === 403 || !lastErr?.status)) {
    return {
      ok: false,
      fallbackRequired: true,
      status: lastErr?.status || 429,
      reason: lastErr?.message || 'lyria_unavailable',
    };
  }
  throw lastErr || new Error('Lyria soundtrack generation failed');
}

export async function synthesizeStudioRussianVoiceover(segments, outDir, rawOpts = {}) {
  const options = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const fetchImpl = options.fetchImpl || fetch;
  const higgsCfg = resolveHiggsTtsConfig(options);
  if (higgsCfg.provider === 'edge') {
    return synthesizeRussianVoiceover(segments, outDir, options);
  }
  const allowLocalHiggs = !options.fetchImpl || options.fetchImpl === fetch || options.enableLocalHiggs === true;

  if (allowLocalHiggs) {
    const shouldTryHiggs = higgsCfg.provider === 'higgs'
      || (higgsCfg.provider === 'auto' && await isHiggsTtsServerAvailable({ ...options, fetchImpl }));
    if (shouldTryHiggs) {
      try {
        return await synthesizeHiggsRussianVoiceover(segments, outDir, { ...options, fetchImpl });
      } catch (err) {
        if (higgsCfg.provider === 'higgs') throw err;
        console.warn(`[TTS] Higgs Audio v3 недоступен (${err.message}), откат на Gemini/Edge.`);
      }
    }
  }

  const apiKey = resolveGeminiApiKey(options.apiKey);
  if (!apiKey) {
    return synthesizeRussianVoiceover(segments, outDir, options);
  }

  const segList = Array.isArray(segments) ? segments : [];
  const absOutDir = path.resolve(outDir);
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
    if (!segId || segId === '.' || segId === '..' || /[/\\:\0]/.test(segId)) {
      throw new Error(`Invalid voiceover segment id: "${seg.id}"`);
    }
    const rawText = String(seg.ttsText || seg.text || '').trim();
    const style = String(seg.style || options.defaultStyle || '').trim();
    const transcript = prepareGeminiTranscript(rawText);
    const cacheKey = crypto
      .createHash('sha1')
      .update(`${voiceProfile.voiceId}|${transcript}|${style}`)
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
      model: options.ttsModel || 'gemini-3.8-flash-tts',
      fetchImpl,
    });

    if (pacingDelayMs > 0) {
      await new Promise((r) => setTimeout(r, pacingDelayMs));
    }

    const tr = await transcribeGeminiWordTimings({
      wavPath,
      fallbackText: rawText,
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
    fs.writeFileSync(metaPath, JSON.stringify(record, null, 2), 'utf8');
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
  const clean = stripTtsMarkersForPlainText(String(rawText || '').replace(/<[^>]+>/g, ' '));
  return clean.split(/\s+/).filter((t) => normalizeRussianWordStem(t).length > 0);
}

/**
 * Aligns continuous word timestamps from one unbroken studio monologue take back onto
 * ordered script segments using monotonic stem matching and proportional guards.
 */
export function alignMonologueWordsToSegments(transcribedWords = [], segmentTexts = [], bounds = null) {
  const segCount = Array.isArray(segmentTexts) ? segmentTexts.length : 0;
  if (segCount === 0) return [];

  const allWords = Array.isArray(transcribedWords)
    ? transcribedWords.filter((w) => w && typeof w.text === 'string' && Number.isFinite(w.offsetMs))
    : [];
  const segTokensList = segmentTexts.map((txt) => extractPlainSpokenTokens(txt));
  const totalSegTokens = Math.max(1, segTokensList.reduce((acc, arr) => acc + arr.length, 0));

  const speechStart = Number.isFinite(bounds?.speechStartMs) ? bounds.speechStartMs : (allWords[0]?.offsetMs ?? 0);
  const speechEnd = Number.isFinite(bounds?.speechEndMs)
    ? bounds.speechEndMs
    : (allWords.length > 0 ? allWords[allWords.length - 1].offsetMs + allWords[allWords.length - 1].durationMs : speechStart + 18000);

  if (allWords.length === 0) {
    let cur = speechStart;
    return segTokensList.map((toks, i) => {
      const dur = Math.max(400, Math.round(((Math.max(1, toks.length)) / totalSegTokens) * Math.max(1000, speechEnd - speechStart)));
      const end = i === segCount - 1 ? speechEnd : cur + dur;
      const slice = buildWeightedFallbackTimings(segmentTexts[i], cur, end);
      cur = end;
      return { speechStartMs: slice[0]?.offsetMs ?? cur, speechEndMs: end, words: slice };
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
      const startMs = slice[0]?.offsetMs ?? (aligned[i - 1]?.speechEndMs ?? speechStart);
      const lastW = slice[slice.length - 1];
      const endMs = Math.max(lastW ? lastW.offsetMs + Math.max(100, lastW.durationMs) : startMs + 500, speechEnd);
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
    const startMs = i === 0
      ? Math.min(slice[0]?.offsetMs ?? speechStart, speechStart)
      : (slice[0]?.offsetMs ?? aligned[i - 1]?.speechEndMs ?? speechStart);
    const lastW = slice[slice.length - 1];
    const endMs = lastW ? lastW.offsetMs + Math.max(90, lastW.durationMs) : startMs + 600;
    aligned.push({ speechStartMs: startMs, speechEndMs: Math.max(startMs + 250, endMs), words: slice });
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
  const fetchImpl = options.fetchImpl || fetch;
  const segList = (Array.isArray(segments) ? segments : []).filter((s) => s && typeof s === 'object' && s.id);
  const absOutDir = path.resolve(outDir);
  fs.mkdirSync(absOutDir, { recursive: true });

  const higgsCfg = resolveHiggsTtsConfig(options);
  if (higgsCfg.provider === 'edge') {
    return synthesizeRussianVoiceover(segments, outDir, options);
  }
  const allowLocalHiggs = !options.fetchImpl || options.fetchImpl === fetch || options.enableLocalHiggs === true;
  if (allowLocalHiggs) {
    const shouldTryHiggs = higgsCfg.provider === 'higgs'
      || (higgsCfg.provider === 'auto' && await isHiggsTtsServerAvailable({ ...options, fetchImpl }));
    if (shouldTryHiggs) {
      try {
        const normalizedSegments = segList.map((seg) => prepareHiggsTranscript(seg.ttsText || seg.text || ''));
        const fullTranscript = normalizedSegments.join(' ').replace(/\s+/g, ' ').trim();
        const monologueStyle = String(options.monologueStyle || options.defaultStyle || 'energetic friendly conversational podcast').trim();
        const cacheKey = crypto
          .createHash('sha1')
          .update(`single-take-higgs-v3|${higgsCfg.model}|${higgsCfg.voice}|${higgsCfg.refAudioPath}|${higgsCfg.refText}|${monologueStyle}|${fullTranscript}`)
          .digest('hex')
          .slice(0, 12);
        const wavPath = path.join(absOutDir, `monologue-higgs-${cacheKey}.wav`);
        const metaPath = path.join(absOutDir, `monologue-higgs-${cacheKey}.json`);

        if (!options.refreshTts && fs.existsSync(wavPath) && fs.existsSync(metaPath)) {
          try {
            const cached = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
            if (Array.isArray(cached) && cached.length === segList.length) {
              return cached.map((item) => ({ ...item, audioPath: wavPath, cached: true }));
            }
          } catch {}
        }

        const synth = await synthesizeHiggsV3Segment({
          ...options,
          text: fullTranscript,
          style: monologueStyle,
          outWavPath: wavPath,
          fetchImpl,
        });

        const monoWords = buildHiggsWeightedWordTimings(fullTranscript, synth.speechStartMs, synth.speechEndMs);
        const perSegment = alignMonologueWordsToSegments(
          monoWords,
          segList.map((s) => s.ttsText || s.text || ''),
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

        fs.writeFileSync(metaPath, JSON.stringify(records, null, 2), 'utf8');
        return records.map((r) => ({ ...r, cached: false }));
      } catch (err) {
        if (higgsCfg.provider === 'higgs') throw err;
        console.warn(`[TTS] Higgs Audio v3 monologue недоступен (${err.message}), откат на Gemini/Edge.`);
      }
    }
  }

  const apiKey = resolveGeminiApiKey(options.apiKey);
  if (!apiKey) {
    return synthesizeRussianVoiceover(segments, outDir, options);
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

  const cacheKey = crypto
    .createHash('sha1')
    .update(`single-take-v2|${voiceProfile.voiceId}|${monologueStyle}|${fullTranscript}`)
    .digest('hex')
    .slice(0, 12);
  const wavPath = path.join(absOutDir, `monologue-${cacheKey}.wav`);
  const metaPath = path.join(absOutDir, `monologue-${cacheKey}.json`);

  if (!options.refreshTts && fs.existsSync(wavPath) && fs.existsSync(metaPath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (Array.isArray(cached) && cached.length === segList.length) {
        return cached.map((item) => ({ ...item, audioPath: wavPath, cached: true }));
      }
    } catch {}
  }

  const synth = await synthesizeGemini38Segment({
    text: fullTranscript,
    style: monologueStyle,
    voiceId: voiceProfile.voiceId,
    outWavPath: wavPath,
    apiKey,
    model: options.ttsModel || 'gemini-3.8-flash-tts',
    fetchImpl,
  });

  if (pacingDelayMs > 0) {
    await new Promise((r) => setTimeout(r, pacingDelayMs));
  }

  const tr = await transcribeGeminiWordTimings({
    wavPath,
    fallbackText: fullTranscript,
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
    segList.map((s) => s.ttsText || s.text || ''),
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

  fs.writeFileSync(metaPath, JSON.stringify(records, null, 2), 'utf8');
  return records.map((r) => ({ ...r, cached: false }));
}
