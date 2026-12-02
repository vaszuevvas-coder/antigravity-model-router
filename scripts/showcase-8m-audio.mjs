/**
 * @file showcase-8m-audio.mjs
 * @description Аудио-подсистема для 8-минутного видео:
 *   - Единоголосная русская озвучка (Gemini 3.8 Flash TTS + 3.5 Transcribe, atempo = 1.000)
 *     с общим откатом на Edge Neural TTS v2 только если Gemini недоступен
 *   - Разбивка на компактные нижние субтитры (5-8 слов) и экспорт .srt
 *   - 8-актный эволюционирующий стерео саундтрек с сайдчейном + 3D Haas SFX
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeWavBufferAcousticMetrics,
  auditSfxCueVariety,
} from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import { loadStudioSfxSamples } from './lib/studio-sfx-library.mjs';
import {
  detectPcmWavSpeechBoundsMs,
  resolveGeminiApiKey,
  synthesizeGemini38Segment,
  transcribeGeminiWordTimings,
} from './lib/gemini-media-engine.mjs';
import {
  probeAudioDurationSec,
  stripTtsMarkersForPlainText,
  synthesizeRussianVoiceover,
} from './lib/edge-tts-v2.mjs';
import {
  isHiggsTtsServerAvailable,
  resolveHiggsTtsConfig,
  synthesizeHiggsRussianVoiceover,
} from './lib/higgs-tts-local.mjs';
import {
  CHAPTERS_SPEC,
  SCENES_SPEC,
  SHOWCASE_META,
  formatReadableSubtitleText,
} from './showcase-8m-data.mjs';

const SAMPLE_RATE = 48000;

export function decodeMonoWavSamples(wavBuf) {
  if (!Buffer.isBuffer(wavBuf) || wavBuf.length < 44) {
    return new Float32Array(0);
  }
  let pos = 12;
  let dataOffset = 44;
  let dataLength = Math.max(0, wavBuf.length - 44);
  while (pos + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', pos, pos + 4);
    const sz = wavBuf.readUInt32LE(pos + 4);
    if (id === 'data') {
      dataOffset = pos + 8;
      dataLength = Math.max(0, Math.min(sz, wavBuf.length - dataOffset));
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  const safeBytes = Math.max(0, Math.min(dataLength, wavBuf.length - dataOffset));
  const count = Math.floor(safeBytes / 2);
  const arr = new Float32Array(count);
  for (let i = 0; i < count; i++) arr[i] = wavBuf.readInt16LE(dataOffset + i * 2) / 32768;
  return arr;
}

export function decodeStereoWavSamples(wavBuf) {
  if (!Buffer.isBuffer(wavBuf) || wavBuf.length < 44) {
    return { left: new Float32Array(0), right: new Float32Array(0) };
  }
  let pos = 12;
  let channels = 2;
  let dataOffset = 44;
  let dataLength = Math.max(0, wavBuf.length - 44);
  while (pos + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', pos, pos + 4);
    const sz = wavBuf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 24 <= wavBuf.length) {
      channels = wavBuf.readUInt16LE(pos + 10) || 2;
    } else if (id === 'data') {
      dataOffset = pos + 8;
      dataLength = Math.max(0, Math.min(sz, wavBuf.length - dataOffset));
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  const safeBytes = Math.max(0, Math.min(dataLength, wavBuf.length - dataOffset));
  const frameCount = Math.floor(safeBytes / (2 * channels));
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    const l = wavBuf.readInt16LE(dataOffset + i * channels * 2) / 32768;
    const r = channels >= 2 ? wavBuf.readInt16LE(dataOffset + (i * channels + 1) * 2) / 32768 : l;
    left[i] = l;
    right[i] = r;
  }
  return { left, right };
}

function encodeStereoPcm16Wav(left, right, sampleRate = SAMPLE_RATE) {
  const n = Math.min(left.length, right.length);
  const dataBytes = n * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < n; i++) {
    const l = Math.max(-0.98, Math.min(0.98, left[i]));
    const r = Math.max(-0.98, Math.min(0.98, right[i]));
    buf.writeInt16LE(Math.round(l * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(r * 32767), 44 + i * 4 + 2);
  }
  return buf;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sanitizeShowcaseTextForEdge(rawText = '') {
  return String(rawText || '')
    .replace(/<\|[^|>]+\|>/g, ' ')
    .replace(/<\s*(?:breath|short\s+pause)\s*\/?>/gi, ', ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+,/g, ',')
    .replace(/,\s*,+/g, ',')
    .replace(/^[\s,]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Синтезирует все 24 сцены единым голосом с кэшем на диск.
 */
export async function synthesizeAllShowcaseVoices(cacheDir, rawOpts = {}) {
  const options = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const forceRefresh = Boolean(options.forceRefresh);
  const scenes = Array.isArray(options.scenes) ? options.scenes : SCENES_SPEC;
  fs.mkdirSync(cacheDir, { recursive: true });
  const style = 'energetic friendly conversational podcast';

  const higgsCfg = resolveHiggsTtsConfig(options);
  const fetchImpl = options.fetchImpl || fetch;
  const allowLocalHiggs = higgsCfg.provider === 'higgs'
    || !options.fetchImpl
    || options.fetchImpl === fetch
    || options.enableLocalHiggs === true;
  if (allowLocalHiggs) {
    const shouldTryHiggs = higgsCfg.provider === 'higgs'
      || (higgsCfg.provider === 'auto' && await isHiggsTtsServerAvailable({ ...options, fetchImpl }));
    if (shouldTryHiggs) {
      try {
        const higgsDir = path.join(cacheDir, 'higgs-v3');
        const segs = await synthesizeHiggsRussianVoiceover(
          scenes.map((sc) => ({
            id: sc.id,
            ttsText: sc.ttsText,
            style: sc.style || style,
          })),
          higgsDir,
          {
            ...options,
            fetchImpl,
            refreshTts: forceRefresh,
            defaultStyle: style,
          }
        );
        return { engine: 'higgs-audio-v3', voiceId: higgsCfg.voice, segments: segs };
      } catch (err) {
        if (higgsCfg.provider === 'higgs') throw err;
        console.warn(`[TTS] Переключение с Higgs Audio v3 на Gemini/Edge (${err.message})`);
      }
    }
  }

  const apiKey = higgsCfg.provider === 'edge' ? '' : resolveGeminiApiKey(options.apiKey);
  const voiceId = 'ru-ru-concierge-1';

  if (higgsCfg.provider === 'gemini' && !apiKey) {
    throw new Error('Gemini TTS requested (provider="gemini"), but GEMINI_API_KEY is missing');
  }

  if (apiKey) {
    const absCacheDir = path.resolve(cacheDir);
    for (const sc of scenes) {
      const scId = String(sc?.id || '').trim();
      if (!scId || scId === '.' || scId === '..' || /[<>:"/\\|?*\0]/.test(scId)) {
        throw new Error(`Invalid showcase scene id: "${sc?.id}"`);
      }
      const probePath = path.resolve(absCacheDir, `${scId}.wav`);
      const relProbe = path.relative(absCacheDir, probePath);
      if (!relProbe || relProbe.startsWith('..') || path.isAbsolute(relProbe) || relProbe.includes(path.sep)) {
        throw new Error(`Showcase scene id escapes cacheDir: "${scId}"`);
      }
    }
    try {
      const results = [];
      let uncachedCalls = 0;
      for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i];
        const scId = String(sc.id).trim();
        const hash = crypto
          .createHash('sha1')
          .update(`v1|${voiceId}|${style}|${sc.ttsText}`)
          .digest('hex')
          .slice(0, 10);
        const wavPath = path.resolve(absCacheDir, `${scId}-${hash}.wav`);
        const metaPath = path.resolve(absCacheDir, `${scId}-${hash}.json`);

        if (!forceRefresh && fs.existsSync(wavPath) && fs.existsSync(metaPath)) {
          try {
            const wavStat = fs.statSync(wavPath);
            if (wavStat.size > 44) {
              const cached = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
              if (Number.isFinite(cached?.durationSec) && cached.durationSec > 0 && Array.isArray(cached.words)) {
                results.push({ ...cached, audioPath: wavPath, cached: true });
                continue;
              }
            }
          } catch {}
        }

        if (forceRefresh && fs.existsSync(metaPath)) {
          try { fs.unlinkSync(metaPath); } catch {}
        }

        if (uncachedCalls > 0 && fetchImpl === fetch) await sleep(1100);
        uncachedCalls++;

        let synth = null;
        const backoff = fetchImpl === fetch ? [8000, 18000, 32000] : [0, 0, 0];
        for (let attempt = 0; attempt <= backoff.length; attempt++) {
          try {
            synth = await synthesizeGemini38Segment({
              text: sc.ttsText,
              style,
              voiceId,
              outWavPath: wavPath,
              apiKey,
              model: 'gemini-3.8-flash-tts',
              fetchImpl,
            });
            break;
          } catch (err) {
            const msg = err?.message || '';
            const isHardDailyLimit = err?.status === 429 && (
              /limit:\s*0\b/i.test(msg) ||
              /per\s*day|requests per day|free tier|retry in \d+h/i.test(msg)
            );
            if (isHardDailyLimit || err?.status === 401 || err?.status === 403 || attempt === backoff.length) {
              throw err;
            }
            console.warn(`      [TTS] Пауза перед повтором ${sc.id} (${msg})...`);
            if (backoff[attempt] > 0) await sleep(backoff[attempt]);
          }
        }

        if (fetchImpl === fetch) await sleep(650);
        const wavBuf = fs.readFileSync(wavPath);
        const rawBounds = detectPcmWavSpeechBoundsMs(wavBuf);
        let durationSec = Number(synth.durationSec) || 0;
        if (durationSec <= 0) {
          try { durationSec = probeAudioDurationSec(wavPath, options); } catch {}
        }
        const bounds = rawBounds.durationMs > 0
          ? rawBounds
          : (durationSec > 0
              ? {
                  durationMs: Math.round(durationSec * 1000),
                  speechStartMs: synth.speechStartMs ?? 0,
                  speechEndMs: synth.speechEndMs > 0 ? synth.speechEndMs : Math.round(durationSec * 1000),
                }
              : rawBounds);
        const tr = await transcribeGeminiWordTimings({
          wavPath,
          fallbackText: sc.ttsText,
          speechBounds: bounds,
          mimeType: synth.mimeType,
          apiKey,
          fetchImpl,
        });

        const rec = {
          id: sc.id,
          engine: synth.engine,
          voiceId,
          audioPath: wavPath,
          durationSec,
          speechStartMs: bounds.speechStartMs,
          speechEndMs: bounds.speechEndMs,
          wordTimingSource: tr.source,
          words: tr.words,
        };
        const tmpMeta = `${metaPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`;
        try {
          fs.writeFileSync(tmpMeta, JSON.stringify(rec, null, 2), 'utf8');
          fs.renameSync(tmpMeta, metaPath);
        } catch (err) {
          try { fs.unlinkSync(tmpMeta); } catch {}
          throw err;
        }
        results.push({ ...rec, cached: false });
        if ((i + 1) % 6 === 0 || i === scenes.length - 1) {
          console.log(`      Озвучено Gemini TTS: ${i + 1}/${scenes.length} сцен`);
        }
      }
      return { engine: 'gemini-3.8-flash-tts', voiceId, segments: results };
    } catch (err) {
      if (higgsCfg.provider === 'gemini') throw err;
      console.warn(`[TTS] Переключение всей озвучки на Edge Neural TTS v2 (${err.message})`);
    }
  }

  // Fallback for all scenes using one single voice ru-RU-DmitryNeural
  const edgeDir = path.join(cacheDir, 'edge-fallback');
  const edgeRes = await synthesizeRussianVoiceover(
    scenes.map((s) => ({
      id: s.id,
      ttsText: sanitizeShowcaseTextForEdge(s.ttsText),
      rate: '+0%',
      pitch: '-2Hz',
    })),
    edgeDir,
    {
      voice: 'ru-RU-DmitryNeural',
      refreshTts: forceRefresh,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.connectFn ? { connectFn: options.connectFn } : {}),
      ...(options.execFileSyncImpl ? { execFileSyncImpl: options.execFileSyncImpl } : {}),
    }
  );
  return { engine: 'edge-tts-v2', voiceId: 'ru-RU-DmitryNeural', segments: edgeRes };
}

/**
 * Строит точный таймлайн при atempo = 1.000 (без ускорения речи).
 */
export function buildShowcaseTimeline(voiceSegments, scenesSpec = SCENES_SPEC) {
  let cursorSec = 0.0;
  const scenes = [];
  const activeSpecs = Array.isArray(scenesSpec) && scenesSpec.length > 0 ? scenesSpec : SCENES_SPEC;
  const segList = Array.isArray(voiceSegments) ? voiceSegments : [];
  const segById = new Map();
  for (const seg of segList) {
    if (seg && typeof seg === 'object' && seg.id) {
      segById.set(String(seg.id).trim(), seg);
    }
  }

  for (let i = 0; i < activeSpecs.length; i++) {
    const spec = activeSpecs[i];
    const specId = String(spec?.id || '').trim();
    let tts = specId && segById.has(specId) ? segById.get(specId) : null;
    if (!tts) {
      const candidate = segList[i];
      if (candidate && (!candidate.id || !specId || String(candidate.id).trim() === specId)) {
        tts = candidate;
      }
    }
    if (!tts || typeof tts.audioPath !== 'string' || !tts.audioPath.trim()) {
      throw new Error(`buildShowcaseTimeline: missing TTS segment or audioPath for scene "${specId || i}"`);
    }
    const prevSpec = i > 0 ? activeSpecs[i - 1] : null;
    const isNewChapter = !prevSpec || prevSpec.chapterIndex !== spec.chapterIndex;

    const toFiniteNum = (v) => (v !== null && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) ? Number(v) : null);
    const words = Array.isArray(tts?.words) ? tts.words.filter((w) => w && typeof w === 'object') : [];
    const finiteOffsetWords = words.filter((w) => toFiniteNum(w.offsetMs) !== null);
    const hasPcm = Number.isFinite(tts?.speechStartMs) && Number.isFinite(tts?.speechEndMs) && tts.speechEndMs > tts.speechStartMs;
    const fallbackDurSec = Number.isFinite(tts?.durationSec) && tts.durationSec > 0 ? tts.durationSec : 15;
    const fallbackEndMs = Math.round(fallbackDurSec * 1000);
    let rawStartMs = 0;
    let rawEndMs = fallbackEndMs;
    if (hasPcm) {
      rawStartMs = tts.speechStartMs;
      rawEndMs = tts.speechEndMs;
    } else if (finiteOffsetWords.length > 0) {
      const firstOff = toFiniteNum(finiteOffsetWords[0].offsetMs);
      const lastWord = finiteOffsetWords[finiteOffsetWords.length - 1];
      const lastOff = toFiniteNum(lastWord.offsetMs);
      const lastDurRaw = toFiniteNum(lastWord.durationMs);
      const lastDur = lastDurRaw !== null && lastDurRaw > 0 ? lastDurRaw : 180;
      rawStartMs = firstOff;
      rawEndMs = lastOff + lastDur;
    }
    if (!Number.isFinite(rawStartMs)) rawStartMs = 0;
    if (!Number.isFinite(rawEndMs) || rawEndMs <= 0) rawEndMs = fallbackEndMs;

    const rawMaxDurSec = Number.isFinite(tts.durationSec) && tts.durationSec > 0
      ? tts.durationSec
      : Math.max(0.2, rawEndMs / 1000);
    const maxDurSec = Number.isFinite(rawMaxDurSec) && rawMaxDurSec > 0 ? rawMaxDurSec : 15;
    let trimStartSec = Number.isFinite(rawStartMs) ? Math.max(0, (rawStartMs - 40) / 1000) : 0;
    let trimEndSec = Number.isFinite(rawEndMs) ? Math.min(maxDurSec, (rawEndMs + 130) / 1000) : maxDurSec;
    if (!Number.isFinite(trimStartSec)) trimStartSec = 0;
    if (!Number.isFinite(trimEndSec)) trimEndSec = maxDurSec;
    const minTrimGap = Math.min(0.1, maxDurSec * 0.5);
    if (trimStartSec > maxDurSec - minTrimGap) {
      trimStartSec = Math.max(0, maxDurSec - minTrimGap);
    }
    if (trimEndSec < trimStartSec + minTrimGap) {
      trimEndSec = Math.min(maxDurSec, trimStartSec + minTrimGap);
      if (trimEndSec <= trimStartSec) {
        trimEndSec = trimStartSec + 0.05;
      }
    }
    const speechDurSec = Math.max(2.0, trimEndSec - trimStartSec);

    const lead = isNewChapter ? 0.24 : (spec.leadSec ?? 0.08);
    const tail = spec.tailSec ?? 0.16;
    const sceneStartSec = Number(cursorSec.toFixed(3));
    const voiceStartSec = Number((sceneStartSec + lead).toFixed(3));
    const voiceEndSec = Number((voiceStartSec + speechDurSec).toFixed(3));
    const sceneEndSec = Number((voiceEndSec + tail).toFixed(3));
    const trimStartMs = Math.round(trimStartSec * 1000);
    const speechSpanMs = Math.max(200, Math.round(speechDurSec * 1000));

    const alignedWords = words.map((w, wi) => {
      const offRaw = toFiniteNum(w.offsetMs);
      const fallbackOff = words.length > 1 ? Math.round((wi / words.length) * speechSpanMs) : 0;
      const durRaw = toFiniteNum(w.durationMs);
      return {
        text: w.text,
        offsetMs: offRaw !== null ? Math.max(0, Math.round(offRaw - trimStartMs)) : fallbackOff,
        durationMs: Math.max(70, Math.round(durRaw !== null && durRaw > 0 ? durRaw : 180)),
      };
    });

    scenes.push({
      ...spec,
      audioPath: tts.audioPath,
      engine: tts.engine,
      trimStartSec,
      trimEndSec,
      speechDurSec,
      startSec: sceneStartSec,
      endSec: sceneEndSec,
      durationSec: Number((sceneEndSec - sceneStartSec).toFixed(3)),
      voiceStartSec,
      voiceEndSec,
      words: alignedWords,
    });
    cursorSec = sceneEndSec;
  }

  const totalDurationSec = Number(cursorSec.toFixed(3));
  const chapters = CHAPTERS_SPEC.map((ch, idx) => {
    const chScenes = scenes.filter((s) => s.chapterIndex === idx);
    if (chScenes.length === 0) return null;
    const startSec = chScenes[0].startSec;
    const endSec = chScenes[chScenes.length - 1].endSec;
    return {
      ...ch,
      startSec,
      endSec,
      durationSec: Number((endSec - startSec).toFixed(3)),
      startFrame: Math.round(startSec * SHOWCASE_META.fps),
      endFrame: Math.round(endSec * SHOWCASE_META.fps),
    };
  }).filter(Boolean);

  return { scenes, chapters, totalDurationSec };
}

/**
 * Разбивает каждую сцену на компактные нижние субтитры (5-8 слов) и формирует .srt.
 */
export function buildCompactSubtitles(alignedScenes) {
  const cues = [];
  for (const sc of alignedScenes) {
    const displayFull = formatReadableSubtitleText(sc.ttsText, sc.displayReplacements);
    const displayTokens = displayFull.split(/\s+/).filter(Boolean);
    const rawWords = Array.isArray(sc.words) && sc.words.length > 0 ? sc.words : null;
    const voiceStartMs = Math.round(sc.voiceStartSec * 1000);
    const voiceSpanMs = Math.max(500, Math.round(sc.speechDurSec * 1000));

    // Chunk display tokens into 6-word readable lines (<= 54 chars preferred)
    const groups = [];
    let buf = [];
    let charLen = 0;
    for (let i = 0; i < displayTokens.length; i++) {
      const tok = displayTokens[i];
      if (buf.length >= 6 || (buf.length >= 4 && charLen + tok.length > 44)) {
        groups.push(buf);
        buf = [tok];
        charLen = tok.length;
      } else {
        buf.push(tok);
        charLen += tok.length + 1;
      }
    }
    if (buf.length > 0) groups.push(buf);

    const totalDisp = Math.max(1, displayTokens.length);
    let tokCursor = 0;
    let prevGroupStartMs = -1;
    for (let gi = 0; gi < groups.length; gi++) {
      const grpWords = groups[gi];
      const frac0 = tokCursor / totalDisp;
      tokCursor += grpWords.length;
      const frac1 = tokCursor / totalDisp;

      let gStartMs;
      let gEndMs;
      if (rawWords && rawWords.length >= groups.length) {
        const i0 = Math.min(rawWords.length - 1, Math.floor(frac0 * rawWords.length));
        const i1 = Math.max(i0, Math.min(rawWords.length - 1, Math.ceil(frac1 * rawWords.length) - 1));
        gStartMs = voiceStartMs + rawWords[i0].offsetMs;
        gEndMs = voiceStartMs + rawWords[i1].offsetMs + Math.max(160, rawWords[i1].durationMs || 180);
      } else if (rawWords && rawWords.length > 0) {
        const asrStartMs = voiceStartMs + rawWords[0].offsetMs;
        const lastAsr = rawWords[rawWords.length - 1];
        const asrEndMs = Math.max(
          voiceStartMs + voiceSpanMs,
          voiceStartMs + lastAsr.offsetMs + Math.max(160, lastAsr.durationMs || 180)
        );
        const spanMs = Math.max(groups.length * 240, asrEndMs - asrStartMs);
        gStartMs = asrStartMs + Math.round(frac0 * spanMs);
        gEndMs = asrStartMs + Math.round(frac1 * spanMs);
      } else {
        gStartMs = voiceStartMs + Math.round(frac0 * voiceSpanMs);
        gEndMs = voiceStartMs + Math.round(frac1 * voiceSpanMs);
      }
      if (prevGroupStartMs >= 0 && gStartMs < prevGroupStartMs + 140) {
        gStartMs = prevGroupStartMs + 160;
      }
      if (gEndMs <= gStartMs + 220) gEndMs = gStartMs + 280;

      let cueStartMs = Math.max(0, gStartMs - 40);
      if (cues.length > 0 && cueStartMs < cues[cues.length - 1].startMs + 140) {
        cueStartMs = cues[cues.length - 1].startMs + 140;
        gStartMs = Math.max(gStartMs, cueStartMs);
        if (gEndMs <= gStartMs + 220) gEndMs = gStartMs + 280;
      }
      prevGroupStartMs = gStartMs;

      const wordItems = grpWords.map((w, wi) => {
        const ws = gStartMs + Math.round((wi / grpWords.length) * (gEndMs - gStartMs));
        const we = gStartMs + Math.round(((wi + 1) / grpWords.length) * (gEndMs - gStartMs));
        return { text: w, startMs: ws, endMs: we };
      });

      cues.push({
        sceneId: sc.id,
        startMs: cueStartMs,
        endMs: Math.max(cueStartMs + 160, gEndMs + 110),
        text: grpWords.join(' '),
        words: wordItems,
      });
    }
  }

  for (let i = 0; i < cues.length - 1; i++) {
    if (cues[i].endMs > cues[i + 1].startMs - 20) {
      cues[i].endMs = Math.max(cues[i].startMs + 120, cues[i + 1].startMs - 20);
      const cue = cues[i];
      if (Array.isArray(cue.words) && cue.words.length > 0 && cue.words[cue.words.length - 1].endMs > cue.endMs) {
        const baseStart = Math.min(Math.max(cue.startMs, cue.words[0].startMs), cue.endMs);
        const span = Math.max(0, cue.endMs - baseStart);
        const wCount = cue.words.length;
        cue.words = cue.words.map((w, wi) => {
          const ws = Math.min(cue.endMs, Math.max(cue.startMs, baseStart + Math.round((wi / wCount) * span)));
          const we = Math.min(cue.endMs, Math.max(ws, baseStart + Math.round(((wi + 1) / wCount) * span)));
          return { ...w, startMs: ws, endMs: we };
        });
      }
    }
  }
  return cues;
}

function fmtSrtTime(ms) {
  const safe = Number.isFinite(Number(ms)) ? Math.max(0, Math.round(Number(ms))) : 0;
  const h = Math.floor(safe / 3600000);
  const m = Math.floor((safe % 3600000) / 60000);
  const s = Math.floor((safe % 60000) / 1000);
  const rem = safe % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(rem).padStart(3, '0')}`;
}

export function formatSubtitlesAsSrt(cues) {
  return cues
    .map((c, idx) => `${idx + 1}\n${fmtSrtTime(c.startMs)} --> ${fmtSrtTime(c.endMs)}\n${c.text}\n`)
    .join('\n');
}

/**
 * Генерирует 3D-SFX события из курсора, камеры и переходов глав.
 */
export function buildShowcaseSfxCues(timeline, manifest) {
  const cues = [];
  const stageW = SHOWCASE_META.width;
  const resolvePan = (x) => {
    if (!Number.isFinite(x)) return 0;
    return Number(Math.max(-0.4, Math.min(0.4, ((x / stageW) - 0.5) * 0.8)).toFixed(3));
  };

  for (let ci = 0; ci < timeline.chapters.length; ci++) {
    const ch = timeline.chapters[ci];
    if (ci === 0) {
      cues.push({ timeSec: 0.04, kind: 'sub_drop', gain: 0.44, variantIndex: 0, pan: 0, label: 'intro_drop' });
      cues.push({ timeSec: 0.14, kind: 'shimmer', gain: 0.34, variantIndex: 0, pan: 0.12, label: 'intro_shimmer' });
    } else {
      cues.push({
        timeSec: Number((ch.startSec + 0.02).toFixed(3)),
        kind: ci % 2 === 0 ? 'riser' : 'whoosh',
        gain: 0.38,
        variantIndex: ci % 5,
        pan: ci % 2 === 0 ? -0.22 : 0.22,
        label: `chapter_${ch.id}`,
      });
    }
  }

  let clickIdx = 0;
  let whooshIdx = 0;
  let cardIdx = 0;
  let dataIdx = 0;
  const clickKinds = ['click', 'ui_toggle', 'magnetic_snap', 'shimmer'];

  for (const sc of timeline.scenes) {
    const dur = sc.durationSec;

    for (const act of sc.cursorScript || []) {
      const t = sc.startSec + act.endP * dur;
      let xStage = act.stagePoint?.x ?? 960;
      if (act.targetRect && manifest?.rects?.[act.targetRect]) {
        const r = manifest.rects[act.targetRect];
        const box = act.targetRect.startsWith('map:') ? SHOWCASE_META.mapStageRect : SHOWCASE_META.cockpitStageRect;
        xStage = box.x + r.cx;
      }
      if (act.click) {
        const chosenKind = act.sfx || clickKinds[clickIdx % clickKinds.length];
        cues.push({
          timeSec: Number(t.toFixed(3)),
          kind: chosenKind,
          gain: chosenKind === 'sub_drop' ? 0.42 : 0.48,
          variantIndex: clickIdx,
          pan: resolvePan(xStage),
          label: `${sc.id}_click_${clickIdx}`,
        });
        clickIdx++;
      } else {
        cues.push({
          timeSec: Number(t.toFixed(3)),
          kind: 'ui_toggle',
          gain: 0.30,
          variantIndex: clickIdx,
          pan: resolvePan(xStage),
          label: `${sc.id}_hover_${clickIdx}`,
        });
        clickIdx++;
      }
    }

    // Intra-scene cuts & camera zooms
    for (const sw of sc.viewSwitches || []) {
      if (!sw.cut || sw.atP <= 0.02) continue;
      const tCut = sc.startSec + sw.atP * dur;
      let kind = whooshIdx % 3 === 0 ? 'whoosh' : (whooshIdx % 3 === 1 ? 'swipe' : 'zoom_in');
      if (sw.stageMode === 'quota_crash') kind = 'data_drop';
      else if (sw.stageMode === 'portal_riser') kind = 'riser';
      cues.push({
        timeSec: Number(tCut.toFixed(3)),
        kind,
        gain: 0.36,
        variantIndex: whooshIdx++,
        pan: whooshIdx % 2 === 0 ? -0.22 : 0.22,
        label: `${sc.id}_cut_${sw.stageMode || whooshIdx}`,
      });
    }

    // Sharp zoom jumps inside keyframes (>= 0.30 zoom delta)
    const kfs = sc.cameraKeyframes || [];
    for (let ki = 1; ki < kfs.length; ki++) {
      const dz = (kfs[ki].zoom || 1) - (kfs[ki - 1].zoom || 1);
      if (Math.abs(dz) >= 0.30 && !kfs[ki].cut) {
        cues.push({
          timeSec: Number((sc.startSec + kfs[ki].atP * dur).toFixed(3)),
          kind: dz > 0 ? 'zoom_in' : 'zoom_out',
          gain: 0.28,
          variantIndex: whooshIdx++,
          pan: dz > 0 ? 0.12 : -0.12,
          label: `${sc.id}_zoom_${ki}`,
        });
      }
    }

    // Telemetry / spotlight card slams
    for (const sp of sc.spotlights || []) {
      const isDrop = /−|->|→|цикл|слом/i.test(String(sp.value || '') + String(sp.label || ''));
      const isCount = /\d/.test(String(sp.value || '')) && !isDrop;
      cues.push({
        timeSec: Number((sc.startSec + sp.startP * dur).toFixed(3)),
        kind: isDrop ? 'data_drop' : (isCount && cardIdx % 2 === 0 ? 'data_count' : 'card_in'),
        gain: 0.34,
        variantIndex: isDrop || isCount ? dataIdx++ : cardIdx++,
        pan: sp.side === 'right' ? 0.24 : -0.24,
        label: `${sc.id}_card_${cardIdx}`,
      });
    }

    // Typing texture on IDE terminal lines
    if (sc.stageMode === 'ide_cockpit') {
      cues.push({
        timeSec: Number((sc.startSec + 0.30 * dur).toFixed(3)),
        kind: 'typing',
        gain: 0.22,
        variantIndex: dataIdx++,
        pan: -0.20,
        label: `${sc.id}_type`,
      });
    }
  }

  // Sort & deduplicate overly dense cues (<65ms)
  cues.sort((a, b) => a.timeSec - b.timeSec);
  const filtered = [];
  for (const c of cues) {
    const prev = filtered[filtered.length - 1];
    if (prev && Math.abs(prev.timeSec - c.timeSec) < 0.065) continue;
    filtered.push(c);
  }
  const check = auditSfxCueVariety(filtered);
  if (!check.ok && timeline.scenes.length > 3) {
    throw new Error(`SFX variety check failed: ${JSON.stringify(check)}`);
  }
  return { cues: filtered, variety: check };
}

/**
 * Сводит голос (подкастный EQ + компрессор, atempo=1.000), 8-главный эволюционирующий
 * фоновый саундтрек с мягким сайдчейн-дакингом и 3D Haas SFX в 48 kHz стерео WAV.
 */
export function buildShowcaseMasterAudio({ timeline, sfxCues, sfxCacheDir = '', tmpDir, outWavPath, voiceOnlyOutPath = '', execFileSyncImpl = execFileSync, ffmpegTimeoutMs = 30000 }) {
  const totalSamples = Math.round(timeline.totalDurationSec * SAMPLE_RATE);
  const voiceTrack = new Float64Array(totalSamples);
  const voiceEqChain = [
    'highpass=f=78',
    'equalizer=f=160:t=q:w=1.1:g=1.6',
    'equalizer=f=3350:t=q:w=1.4:g=-1.8',
    'equalizer=f=7200:t=q:w=1.5:g=-1.2',
    'acompressor=threshold=-19dB:ratio=2.1:attack=14:release=135:makeup=1.9dB',
    'aresample=48000',
  ];

  const absTmpDir = path.resolve(tmpDir);
  const validatedCleanWavs = [];
  for (const sc of timeline.scenes) {
    const scId = String(sc?.id || '').trim();
    if (!scId || scId === '.' || scId === '..' || /[<>:"/\\|?*\x00-\x1f]/.test(scId)) {
      throw new Error(`Invalid showcase scene id: "${sc?.id}"`);
    }
    const cleanWav = path.resolve(absTmpDir, `${scId}-48k.wav`);
    const relCleanWav = path.relative(absTmpDir, cleanWav);
    if (!relCleanWav || relCleanWav.startsWith('..') || path.isAbsolute(relCleanWav) || relCleanWav.includes(path.sep)) {
      throw new Error(`Showcase scene id escapes tmpDir: "${scId}"`);
    }
    validatedCleanWavs.push(cleanWav);
  }

  for (let si = 0; si < timeline.scenes.length; si++) {
    const sc = timeline.scenes[si];
    const cleanWav = validatedCleanWavs[si];
    const safeTrimStart = Math.max(0, Number(sc.trimStartSec) || 0);
    const safeTrimEnd = Math.max(safeTrimStart + 0.05, Number(sc.trimEndSec) || (safeTrimStart + 0.05));
    const trimDur = Math.max(0.4, safeTrimEnd - safeTrimStart);
    const fadeOutSt = Math.max(0.05, trimDur - 0.035);
    const filters = [
      `atrim=start=${safeTrimStart.toFixed(3)}:end=${safeTrimEnd.toFixed(3)}`,
      'asetpts=PTS-STARTPTS',
      'afade=t=in:st=0:d=0.015',
      `afade=t=out:st=${fadeOutSt.toFixed(3)}:d=0.035`,
      ...voiceEqChain,
    ].join(',');
    execFileSyncImpl('ffmpeg', [
      '-y', '-i', sc.audioPath,
      '-af', filters,
      '-ac', '1', '-ar', String(SAMPLE_RATE), '-c:a', 'pcm_s16le',
      cleanWav,
    ], { stdio: 'ignore', windowsHide: true, timeout: ffmpegTimeoutMs });

    const samples = decodeMonoWavSamples(fs.readFileSync(cleanWav));
    const startSample = Math.max(0, Math.round(sc.voiceStartSec * SAMPLE_RATE));
    for (let i = 0; i < samples.length && startSample + i < totalSamples; i++) {
      voiceTrack[startSample + i] += samples[i] * 1.16;
    }
  }

  // Smooth sidechain envelope follower
  const voiceEnv = new Float64Array(totalSamples);
  let env = 0;
  for (let i = 0; i < totalSamples; i++) {
    const a = Math.abs(voiceTrack[i]);
    const coeff = a > env ? 0.0045 : 0.00014;
    env += coeff * (a - env);
    voiceEnv[i] = env;
  }

  // Evolving 8-act ambient-tech instrumental score (48 kHz stereo)
  const left = new Float64Array(totalSamples);
  const right = new Float64Array(totalSamples);
  const actModes = [
    // Ch1: Tension D minor -> Teal resolution
    [{ r: 73.42, t: 174.61, s: 261.63 }, { r: 65.41, t: 155.56, s: 233.08 }, { r: 58.27, t: 146.83, s: 220.0 }, { r: 65.41, t: 164.81, s: 246.94 }],
    // Ch2: Warm cockpit groove (A minor / F / G / Em)
    [{ r: 55.0, t: 130.81, s: 196.0 }, { r: 43.65, t: 110.0, s: 164.81 }, { r: 49.0, t: 123.47, s: 185.0 }, { r: 41.2, t: 98.0, s: 146.83 }],
    // Ch3: Focused analytical pulse
    [{ r: 61.74, t: 146.83, s: 220.0 }, { r: 55.0, t: 130.81, s: 196.0 }, { r: 49.0, t: 116.54, s: 174.61 }, { r: 55.0, t: 138.59, s: 207.65 }],
    // Ch4: Energetic WebGL2 Project Map groove
    [{ r: 73.42, t: 174.61, s: 261.63 }, { r: 58.27, t: 146.83, s: 220.0 }, { r: 49.0, t: 116.54, s: 174.61 }, { r: 55.0, t: 146.83, s: 220.0 }],
    // Ch5: Hardware coprocessor tight rhythm
    [{ r: 65.41, t: 155.56, s: 233.08 }, { r: 58.27, t: 138.59, s: 207.65 }, { r: 51.91, t: 130.81, s: 196.0 }, { r: 58.27, t: 146.83, s: 220.0 }],
    // Ch6: Guard Dock calm protective pad
    [{ r: 49.0, t: 123.47, s: 185.0 }, { r: 55.0, t: 130.81, s: 196.0 }, { r: 61.74, t: 146.83, s: 220.0 }, { r: 55.0, t: 130.81, s: 196.0 }],
    // Ch7: Uplifting benefits & clarity
    [{ r: 65.41, t: 164.81, s: 246.94 }, { r: 55.0, t: 130.81, s: 196.0 }, { r: 73.42, t: 185.0, s: 277.18 }, { r: 61.74, t: 146.83, s: 220.0 }],
    // Ch8: Warm inspiring resolution
    [{ r: 58.27, t: 146.83, s: 220.0 }, { r: 65.41, t: 164.81, s: 246.94 }, { r: 73.42, t: 185.0, s: 277.18 }, { r: 73.42, t: 185.0, s: 293.66 }],
  ];

  // Minimalist Linear / Apple Dark-Tech Pulse Score (warm filtered sub-bass + restrained pad + tight kick, ZERO cheesy sine arp)
  const bpm = 120;
  const beatDur = 60 / bpm;
  const barDur = beatDur * 4;
  let bassPh = 0;
  let padPhA = 0;
  let padPhB = 0;
  let padPhC = 0;
  let kickPh = 0;
  let lpL = 0;
  let lpR = 0;
  let chCursor = 0;
  const chEnds = timeline.chapters.map((c) => c.endSec);

  for (let i = 0; i < totalSamples; i++) {
    const t = i / SAMPLE_RATE;
    while (chCursor < chEnds.length - 1 && t >= chEnds[chCursor]) chCursor++;
    const prog = actModes[chCursor % actModes.length];
    const barIdx = Math.floor(t / barDur);
    const beatIdx = Math.floor(t / beatDur);
    const beatPos = (t % beatDur) / beatDur;
    const chord = prog[barIdx % prog.length];

    const masterEnv = Math.min(1, t / 0.25) * (t > timeline.totalDurationSec - 1.2 ? Math.max(0, (timeline.totalDurationSec - t) / 1.2) : 1);

    // Tight, warm dark-tech low-end kick pulse on beat 1 & 3 (or steady quarter-pulse)
    let kick = 0;
    if (beatIdx % 2 === 0) {
      const kEnv = Math.exp(-beatPos * 14);
      const kf = 104 * Math.exp(-beatPos * 22) + 42;
      kickPh += (2 * Math.PI * kf) / SAMPLE_RATE;
      kick = Math.sin(kickPh) * kEnv * 0.082;
    }

    // Sidechain breath off kick + voice
    const pumpGain = 0.65 + 0.35 * Math.min(1, beatPos * 2.2);
    bassPh += (2 * Math.PI * chord.r) / SAMPLE_RATE;
    const sub = (Math.sin(bassPh) * 0.86 + Math.sin(bassPh * 2) * 0.14) * 0.068 * pumpGain;

    padPhA += (2 * Math.PI * chord.r * 2.0) / SAMPLE_RATE;
    padPhB += (2 * Math.PI * chord.t) / SAMPLE_RATE;
    padPhC += (2 * Math.PI * chord.s) / SAMPLE_RATE;
    const padL = (Math.sin(padPhA) * 0.42 + Math.sin(padPhB + 0.35) * 0.32 + Math.sin(padPhC - 0.25) * 0.20) * 0.036;
    const padR = (Math.sin(padPhA + 0.28) * 0.42 + Math.sin(padPhB - 0.32) * 0.32 + Math.sin(padPhC + 0.38) * 0.20) * 0.036;

    lpL += 0.13 * ((sub + padL + kick) - lpL);
    lpR += 0.13 * ((sub + padR + kick) - lpR);
    const duckGain = Math.max(0.16, 1.0 - Math.min(0.84, voiceEnv[i] * 8.6));
    left[i] = (lpL * duckGain + voiceTrack[i] * 0.99) * masterEnv;
    right[i] = (lpR * duckGain + voiceTrack[i] * 0.99) * masterEnv;
  }

  // Layer real studio CC0 foley / UI / transition SFX with round-robin variation
  for (let idx = 0; idx < sfxCues.length; idx++) {
    const cue = sfxCues[idx];
    const decoded = loadStudioSfxSamples(
      cue.kind,
      Number.isFinite(Number(cue.variantIndex)) ? Number(cue.variantIndex) : idx,
      sfxCacheDir,
      Number.isFinite(Number(cue.pan)) ? Number(cue.pan) : 0,
      idx + 31
    );
    const startSample = Math.max(0, Math.round(cue.timeSec * SAMPLE_RATE));
    const gainBase = cue.gain || 0.42;
    const fadeLen = Math.min(240, Math.floor(decoded.left.length * 0.15));
    for (let j = 0; j < decoded.left.length && startSample + j < totalSamples; j++) {
      const envFade = j > decoded.left.length - fadeLen ? (decoded.left.length - j) / Math.max(1, fadeLen) : 1;
      left[startSample + j] += decoded.left[j] * gainBase * envFade;
      right[startSample + j] += decoded.right[j] * gainBase * envFade;
    }
  }

  // Soft-knee limiter
  let peak = 0;
  for (let i = 0; i < totalSamples; i++) {
    left[i] = Math.tanh(left[i] * 1.04);
    right[i] = Math.tanh(right[i] * 1.04);
    const a = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (a > peak) peak = a;
  }
  const scale = peak > 0.86 ? 0.86 / peak : 1;
  for (let i = 0; i < totalSamples; i++) {
    left[i] *= scale;
    right[i] *= scale;
  }

  const stereoWav = encodeStereoPcm16Wav(left, right, SAMPLE_RATE);
  fs.writeFileSync(outWavPath, stereoWav);
  if (voiceOnlyOutPath) {
    const vPeak = voiceTrack.reduce((mx, v) => Math.max(mx, Math.abs(v)), 0);
    const vScale = vPeak > 0.88 ? 0.88 / vPeak : 1;
    const vNorm = new Float64Array(totalSamples);
    for (let i = 0; i < totalSamples; i++) vNorm[i] = voiceTrack[i] * vScale;
    fs.writeFileSync(voiceOnlyOutPath, encodeStereoPcm16Wav(vNorm, vNorm, SAMPLE_RATE));
  }
  return analyzeWavBufferAcousticMetrics(stereoWav);
}
