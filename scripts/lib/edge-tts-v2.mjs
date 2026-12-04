#!/usr/bin/env node
/**
 * @file edge-tts-v2.mjs
 * @description Zero-dependency Russian TTS synthesizer with Microsoft Edge Neural TTS v2
 *              (Sec-MS-GEC-Version 2-143.0.3650.75 + WordBoundary timestamps), plus automatic
 *              Google Translate TTS & Windows WinRT fallbacks.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const CHROMIUM_MAJOR_VERSION = '143';
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
const WIN_EPOCH = 11644473600n;
const U32_MASK = 0xFFFFFFFFn;

// FIPS 180-4 & Edge DRM v2 constants
const SHA256_INITIAL = [
  0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A,
  0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
];
const SHA256_STATE = [
  0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A,
  0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2,
];
const SHA256_SCHEDULE = [
  0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA,
  0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
  0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33,
  0xD258B060, 0x72766564,
];
const SHA256_ROUND_CONSTANTS = [
  0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5,
  0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
  0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3,
  0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
  0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC,
  0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
  0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7,
  0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
  0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13,
  0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
  0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3,
  0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
  0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5,
  0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
  0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208,
  0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
];
const SHA256_ADJUSTMENT = 0xC9DC06A7;
const SHA256_BLOCK_CONSTANTS = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15),
];
const SHA256_SIGMA0_ADJUSTMENT = 0x059C0B80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000B92C0;

const CS64_COEFFICIENTS = [
  [0xE82E91B1, 0xB32700D0],
  [0x44DE24C6, 0x88DFF51D],
  [0x3BEB65BC, 0x29514038],
  [0xC89C5933, 0xB328CBDF],
  [0x8D1EC211, 0xD405B4D5],
  [0x314EF5D5, 0x26E55F3C],
  [0xE92491B1, 0x607801C6],
  [0xF0A5B9D5, 0x82B2C1FB],
  [0x06064CF3, 0xFA51A3DA],
  [0xDA79FA60, 0x207CC464],
  [0xBED20560, 0x3C3C74F3],
  [0x89F9C9F8, 0xD2D14B61],
  [0x35FA38C6, 0xBB04A2C1],
  [0xCB49E3C6, 0xC5626167],
];
const CS64_FACTOR = 0x82893933n;
const CS64_ADJUSTMENT0 = 0xF2F90B1An;
const CS64_ADJUSTMENT1 = 0x0B1A0000n;

function u32(n) {
  return Number(BigInt.asUintN(32, BigInt(n)));
}

function rotr32(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function rol16(x) {
  const v = x >>> 0;
  return (((v << 16) | (v >>> 16)) >>> 0);
}

function sigma0(v) {
  return (rotr32(v, 7) ^ rotr32(v, 18) ^ (v >>> 3)) >>> 0;
}

function sigma1(v) {
  return (rotr32(v, 17) ^ rotr32(v, 19) ^ (v >>> 10)) >>> 0;
}

function expandSha256Schedule(words, firstWord = 16) {
  for (let i = firstWord; i < 64; i++) {
    const s1 = sigma1(words[i - 2]);
    const s0 = sigma0(words[i - 15]);
    words[i] = (s1 + words[i - 7] + s0 + words[i - 16]) >>> 0;
  }
}

function sha256Rounds(state, words, firstRound = 0) {
  let [a, b, c, d, e, f, g, h] = state.map((x) => x >>> 0);
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
  for (let i = firstRound; i < 64; i++) {
    const S1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
    const ch = ((e & f) ^ ((~e) & g)) >>> 0;
    const t1 = (h + S1 + ch + constants[i] + words[i]) >>> 0;
    const S0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
    const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
    const t2 = (S0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}

function sha256Init(data7) {
  const words = new Array(64).fill(0);
  words[14] = ((data7[0] << 16) | (data7[1] << 8) | data7[2]) >>> 0;
  words[15] = ((data7[3] << 24) | (data7[4] << 16) | (data7[5] << 8) | data7[6]) >>> 0;
  for (let i = 16; i < 30; i++) {
    let val = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      const s1 = sigma1(words[i - 2]);
      val = (val + (i === 16 ? (s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0 : s1)) >>> 0;
    }
    if (i - 7 >= 14) val = (val + words[i - 7]) >>> 0;
    if (i - 15 >= 14) {
      const s0 = sigma0(words[i - 15]);
      val = (val + (i === 29 ? (s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0 : s0)) >>> 0;
    }
    words[i] = val >>> 0;
  }
  words[30] = (
    sigma1(words[28]) +
    words[23] +
    sigma0(words[15]) +
    words[14] +
    SHA256_ADJUSTMENT -
    SHA256_ROUND_CONSTANTS[14]
  ) >>> 0;
  expandSha256Schedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((x, idx) => (x + working[idx]) >>> 0);
}

function customSha256Digest(dataBuf) {
  if (dataBuf.length < 7) throw new Error('Token salt < 7 bytes');
  const totalLen = 57 + dataBuf.length;
  const zeroPadLen = (55 - (totalLen % 64) + 64) % 64;
  const padded = Buffer.concat([
    dataBuf.subarray(7),
    Buffer.from([0x80]),
    Buffer.alloc(zeroPadLen, 0),
    Buffer.alloc(8),
  ]);
  padded.writeBigUInt64BE(BigInt(totalLen) * 8n, padded.length - 8);
  let state = sha256Init(dataBuf.subarray(0, 7));
  for (let off = 0; off < padded.length; off += 64) {
    const words = new Array(64);
    for (let j = 0; j < 16; j++) words[j] = padded.readUInt32BE(off + j * 4);
    expandSha256Schedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = state.map((x, idx) => (x + working[idx]) >>> 0);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32BE(state[i] >>> 0, i * 4);
  return out;
}

function wordsLe4Even(buf) {
  const padLen = (-buf.length % 4 + 4) % 4;
  const padded = padLen ? Buffer.concat([buf, Buffer.alloc(padLen, 0)]) : buf;
  const words = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push(padded.readUInt32LE(i));
  }
  if (words.length % 2 === 1) words.push(0);
  return words;
}

function mul32(a, b) {
  return Number((BigInt(a >>> 0) * BigInt(b >>> 0)) & U32_MASK);
}

function cs64Digest(dataBuf, digestBuf) {
  const keyA = BigInt((digestBuf.readUInt32LE(0) | 1) >>> 0);
  const keyB = BigInt((digestBuf.readUInt32LE(4) | 1) >>> 0);
  const factors = [
    Number((keyA * CS64_FACTOR) & U32_MASK),
    Number((keyB * CS64_FACTOR) & U32_MASK),
  ];
  const terms = [];
  const offsets = [];
  for (let idx = 0; idx < CS64_COEFFICIENTS.length; idx++) {
    const [coeff, off] = CS64_COEFFICIENTS[idx];
    terms.push(mul32(coeff, factors[idx % 2]));
    offsets.push(off >>> 0);
  }
  const dataWords = wordsLe4Even(Buffer.concat([Buffer.from([0]), dataBuf]));
  for (let idx = 0; idx < dataWords.length; idx++) {
    const w = BigInt(dataWords[idx] >>> 0);
    let term = (w * (idx % 2 === 0 ? keyA : keyB)) & U32_MASK;
    let offset = (BigInt(rol16(Number(w))) * (idx % 2 === 0 ? 0xEF0569FBn : 0xC31713DBn)) & U32_MASK;
    if (idx === 0) {
      term = (term + CS64_ADJUSTMENT0 * BigInt(factors[0])) & U32_MASK;
      offset = (offset + CS64_ADJUSTMENT1) & U32_MASK;
    }
    terms.push(Number(term));
    offsets.push(Number(offset));
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let idx = 0; idx < terms.length; idx += 2) {
    const x = terms[idx];
    const y = terms[idx + 1];
    let t = rol16((offsets[idx] + x) >>> 0);
    let q = mul32(t, 0x76F50F34);
    swapAcc = (swapAcc + (mul32(rol16(q), 0xC3EFEA97) + q)) >>> 0;

    t = rol16((offsets[idx + 1] + y) >>> 0);
    q = mul32(t, 0x1881CE3C);
    swapLast = (mul32(rol16(q), 0x35BD1EC9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (mul32(state, Number(keyA)) + x) >>> 0;
    state = mul32(rol16(state), 0xCF98B111);
    state = mul32(rol16(state), 0x87085B9F);
    state = mul32(rol16(state), 0x12CEB96D);
    state = mul32(rol16(state), 0x257E1D83);
    acc = (acc + state) >>> 0;

    t = (mul32(state, Number(keyB)) + y) >>> 0;
    t = mul32(rol16(t), 0xA27416F5);
    t = mul32(rol16(t), 0xD38396FF);
    state = mul32(rol16(mul32(rol16(t), 0x7C932B89)), 0xBFA49F69);
    acc = (acc + state) >>> 0;
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0];
}

export function generateSecMsGecV2(unixSec = Math.floor(Date.now() / 1000)) {
  const rawSec = Number(unixSec);
  const safeSec = Number.isFinite(rawSec) ? Math.floor(rawSec) : Math.floor(Date.now() / 1000);
  const secBig = BigInt(safeSec);
  let ticks = secBig + WIN_EPOCH;
  ticks -= ticks % 300n;
  ticks *= 10000000n;
  const dataBuf = Buffer.from(`${ticks.toString()}${TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const digest = customSha256Digest(dataBuf);
  const [cs0, cs1] = cs64Digest(dataBuf, digest);
  const csBuf = Buffer.alloc(8);
  csBuf.writeUInt32LE(cs0 >>> 0, 0);
  csBuf.writeUInt32LE(cs1 >>> 0, 4);
  return `${csBuf.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`;
}

function escapeXml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export const RUSSIAN_TTS_LEXICON = Object.freeze({
  // Mandatory "ё" restoration for unambiguous high-frequency promo & tech words
  'тяжелая': 'тяжёлая',
  'тяжелой': 'тяжёлой',
  'тяжелую': 'тяжёлую',
  'тяжелые': 'тяжёлые',
  'тяжелых': 'тяжёлых',
  'подберет': 'подберёт',
  'соберет': 'соберёт',
  'разберет': 'разберёт',
  'уберет': 'уберёт',
  'найдет': 'найдёт',
  'пройдет': 'пройдёт',
  'перейдет': 'перейдёт',
  'пойдет': 'пойдёт',
  'дает': 'даёт',
  'выдает': 'выдаёт',
  'передает': 'передаёт',
  'создает': 'создаёт',
  'узнает': 'узнаёт',
  'счет': 'счёт',
  'расчет': 'расчёт',
  'отчет': 'отчёт',
  'объем': 'объём',
  'прием': 'приём',
  'надежно': 'надёжно',
  'надежный': 'надёжный',
  'еще': 'ещё',
  'всегда': 'всегда',
  'всего': 'всего',
  'вместе': 'вместе',
  'зеленый': 'зелёный',
  'четкий': 'чёткий',
  'четко': 'чётко',
  'черный': 'чёрный',
  // Product & tech loanword phonetics
  'the tunnel': 'Зэ Таннел',
  'antigravity': 'Антигравити',
  'webgl2': 'Веб-Джи-Эль два',
  'webgl': 'Веб-Джи-Эль',
  'ram': 'оперативка',
  'gpu': 'видеокарта',
  'cpu': 'процессор',
  'llm': 'нейросеть',
  'shorts': 'Шортс',
  'reels': 'Рилс',
});

function preserveCaseMatch(source, replacement) {
  if (!source || !replacement) return replacement;
  if (source === source.toUpperCase() && source !== source.toLowerCase()) {
    return replacement.toUpperCase();
  }
  const first = source[0];
  if (first && first === first.toUpperCase() && first !== first.toLowerCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

/**
 * Normalizes Russian voiceover text: restores mandatory "ё", transliterates Latin tech tokens,
 * and preserves pause markers (`|` or `[pause:Xms]`) for SSML prosody synthesis.
 */
export function normalizeRussianVoiceoverText(text = '', customMap = {}) {
  let out = String(text || '').replace(/\s+/g, ' ').trim();
  if (!out) return '';
  const merged = Object.create(null);
  for (const [k, v] of Object.entries(RUSSIAN_TTS_LEXICON)) {
    if (!k) continue;
    merged[k.toLowerCase()] = v;
  }
  if (customMap && typeof customMap === 'object') {
    for (const [k, v] of Object.entries(customMap)) {
      if (!k) continue;
      merged[k.toLowerCase()] = v;
    }
  }
  const keys = Object.keys(merged).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (!key) continue;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu');
    const target = String(merged[key]);
    out = out.replace(re, (m) => preserveCaseMatch(m, target));
  }
  return out;
}

function stripControlTagsBeforePauseSplit(text = '', { breathAsPause = false } = {}) {
  let out = String(text || '').replace(/<\|[^|>]+\|>/g, ' ');
  if (breathAsPause) {
    out = out.replace(/<\s*(?:breath|short\s+pause)\s*\/?>/gi, ' [pause:140ms] ');
  }
  return out.replace(/<[^>]+>/g, ' ');
}

export function stripTtsMarkersForPlainText(text = '') {
  return stripControlTagsBeforePauseSplit(text, { breathAsPause: false })
    .replace(/\s*\|\s*/g, ', ')
    .replace(/\s*\[pause:\s*\d+\s*ms\]\s*/gi, ', ')
    .replace(/\s+,/g, ',')
    .replace(/,\s*,+/g, ',')
    .replace(/^[\s,]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildEdgeSsmlBody({
  text = '',
  voice = 'ru-RU-DmitryNeural',
  rate = '+10%',
  pitch = '+0Hz',
  contour = '',
  breakMs = 110,
  allowBreaks = true,
  allowContour = true,
} = {}) {
  const cleanedInput = stripControlTagsBeforePauseSplit(text, { breathAsPause: allowBreaks });
  const normalized = normalizeRussianVoiceoverText(cleanedInput);
  const safeBreakMs = Math.max(40, Math.min(1200, Number(breakMs) || 110));
  const innerXml = allowBreaks
    ? normalized
        .split(/\s*\|\s*/)
        .map((chunk) =>
          chunk
            .split(/(\[pause:\s*\d+\s*ms\])/gi)
            .map((part) => {
              const pm = /^\[pause:\s*(\d+)\s*ms\]$/i.exec(part);
              if (pm) {
                const ms = Math.max(40, Math.min(1200, Number(pm[1]) || safeBreakMs));
                return `<break time='${ms}ms'/>`;
              }
              return escapeXml(part);
            })
            .join('')
        )
        .filter((s) => s.length > 0)
        .join(`<break time='${safeBreakMs}ms'/>`)
    : escapeXml(stripTtsMarkersForPlainText(normalized));

  const contourAttr = allowContour && typeof contour === 'string' && contour.trim()
    ? ` contour='${escapeXml(contour.trim())}'`
    : '';
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='ru-RU'><voice name='${escapeXml(voice)}'><prosody pitch='${escapeXml(pitch)}' rate='${escapeXml(rate)}'${contourAttr}>${innerXml}</prosody></voice></speak>`;
}

async function fetchEdgeServerUnixSec(fetchImpl = fetch) {
  let res = null;
  try {
    res = await fetchImpl(
      `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`,
      {
        headers: {
          'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
        },
        signal: AbortSignal.timeout(5000),
      }
    );
    const srvDate = res?.headers?.get?.('date');
    const parsedMs = srvDate ? new Date(srvDate).getTime() : NaN;
    return Number.isFinite(parsedMs) ? Math.floor(parsedMs / 1000) : Math.floor(Date.now() / 1000);
  } finally {
    try {
      await res?.body?.cancel?.();
    } catch {}
  }
}

function buildMaskedWsClientFrame(opcode, payloadBuf) {
  const mask = crypto.randomBytes(4);
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

function createWsFrameParser(onFrame) {
  let buf = Buffer.alloc(0);
  let fragOpcode = null;
  let fragChunks = [];
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0F;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7F;
      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      let maskKey = null;
      if (masked) {
        if (buf.length < offset + 4) return;
        maskKey = buf.subarray(offset, offset + 4);
        offset += 4;
      }
      if (buf.length < offset + payloadLen) return;
      let payload = buf.subarray(offset, offset + payloadLen);
      if (maskKey) {
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ maskKey[i & 3];
        payload = unmasked;
      }
      buf = buf.subarray(offset + payloadLen);

      if (opcode >= 0x8) {
        onFrame(opcode, payload);
        continue;
      }
      if (opcode === 0x0) {
        if (fragOpcode === null) continue;
        fragChunks.push(payload);
        if (fin) {
          const fullPayload = Buffer.concat(fragChunks);
          const resolvedOpcode = fragOpcode;
          fragOpcode = null;
          fragChunks = [];
          onFrame(resolvedOpcode, fullPayload);
        }
        continue;
      }
      if (!fin) {
        fragOpcode = opcode;
        fragChunks = [payload];
      } else {
        fragOpcode = null;
        fragChunks = [];
        onFrame(opcode, payload);
      }
    }
  };
}

const NOOP_SOCKET_ERROR = () => {};

export async function synthesizeEdgeNeuralSegment(rawOpts = {}) {
  const {
    text = '',
    outMp3Path = '',
    voice = 'ru-RU-DmitryNeural',
    rate = '+10%',
    pitch = '+0Hz',
    contour = '',
    breakMs = 110,
    allowBreaks = true,
    allowContour = true,
    serverUnixSec = null,
    timeoutMs = 18000,
    connectFn = null,
    fetchImpl = fetch,
  } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  if (!String(text || '').trim() || typeof outMp3Path !== 'string' || !outMp3Path.trim()) {
    throw new Error('synthesizeEdgeNeuralSegment requires non-empty text and outMp3Path');
  }
  let unixSec = Number.isFinite(Number(serverUnixSec)) && Number(serverUnixSec) > 0
    ? Math.floor(Number(serverUnixSec))
    : 0;
  if (!unixSec) {
    try {
      unixSec = await fetchEdgeServerUnixSec(fetchImpl);
    } catch {
      unixSec = Math.floor(Date.now() / 1000);
    }
  }
  const secMsGec = generateSecMsGecV2(unixSec);
  const connId = crypto.randomUUID().replace(/-/g, '');
  const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
  const wsPath = `/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}&ConnectionId=${connId}`;
  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 18000;

  return new Promise((resolve, reject) => {
    const sock = typeof connectFn === 'function'
      ? connectFn()
      : tls.connect(443, 'speech.platform.bing.com', {
          servername: 'speech.platform.bing.com',
          ALPNProtocols: ['http/1.1'],
          minVersion: 'TLSv1.2',
          maxVersion: 'TLSv1.2',
        });

    let upgraded = false;
    let headerBuf = Buffer.alloc(0);
    const audioChunks = [];
    const wordTimings = [];
    let settled = false;
    let turnEnded = false;

    const timeout = setTimeout(() => {
      finish(new Error('Edge TTS WebSocket timeout'));
    }, effectiveTimeoutMs);

    let onConnect = null;
    let onData = null;
    let onError = null;
    let onEnd = null;
    let onClose = null;

    const detachSocketListeners = () => {
      const remove = typeof sock.off === 'function'
        ? (ev, fn) => sock.off(ev, fn)
        : (typeof sock.removeListener === 'function' ? (ev, fn) => sock.removeListener(ev, fn) : null);
      if (remove) {
        if (onConnect) { try { remove('connect', onConnect); } catch {} }
        if (onData) { try { remove('data', onData); } catch {} }
        if (onError) { try { remove('error', onError); } catch {} }
        if (onEnd) { try { remove('end', onEnd); } catch {} }
        if (onClose) { try { remove('close', onClose); } catch {} }
      }
      if (typeof sock.on === 'function') {
        try { sock.on('error', NOOP_SOCKET_ERROR); } catch {}
      }
    };

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      detachSocketListeners();
      if (err) {
        audioChunks.length = 0;
        headerBuf = Buffer.alloc(0);
        try { sock.destroy?.(); } catch {}
        try { sock.unref?.(); } catch {}
        reject(err);
        return;
      }
      const audioBuf = Buffer.concat(audioChunks);
      audioChunks.length = 0;
      headerBuf = Buffer.alloc(0);
      try { sock.end?.(); } catch {}
      try { sock.destroy?.(); } catch {}
      try { sock.unref?.(); } catch {}
      if (audioBuf.length < 256) {
        reject(new Error('Edge TTS returned empty audio'));
        return;
      }
      try {
        fs.writeFileSync(outMp3Path, audioBuf);
      } catch (writeErr) {
        reject(writeErr);
        return;
      }
      resolve({ engine: 'edge-neural-v2', audioPath: outMp3Path, words: wordTimings, bytes: audioBuf.length });
    };

    const feedWs = createWsFrameParser((opcode, payload) => {
      if (settled) return;
      if (opcode === 0x8) {
        finish(turnEnded ? null : new Error('WebSocket closed before turn.end'));
        return;
      }
      if (opcode === 0x9) {
        if (!settled && !sock.destroyed && sock.writable !== false) {
          try {
            sock.write(buildMaskedWsClientFrame(0xA, payload));
          } catch (writeErr) {
            finish(writeErr);
          }
        }
        return;
      }
      if (opcode === 0x1) {
        const msg = payload.toString('utf8');
        if (msg.includes('Path:audio.metadata')) {
          const sep = msg.indexOf('\r\n\r\n');
          if (sep !== -1) {
            try {
              const meta = JSON.parse(msg.slice(sep + 4));
              for (const item of meta.Metadata || []) {
                if (item?.Type === 'WordBoundary' && item.Data) {
                  wordTimings.push({
                    text: item.Data.text?.Text || '',
                    offsetMs: Math.round((item.Data.Offset || 0) / 10000),
                    durationMs: Math.round((item.Data.Duration || 0) / 10000),
                  });
                }
              }
            } catch {}
          }
        } else if (msg.includes('Path:turn.end')) {
          turnEnded = true;
          finish(null);
        }
      } else if (opcode === 0x2) {
        if (payload.length >= 2) {
          const hdrLen = payload.readUInt16BE(0);
          const bodyStart = 2 + hdrLen;
          if (bodyStart < payload.length) {
            const hdrStr = payload.subarray(2, bodyStart).toString('utf8');
            if (hdrStr.includes('Path:audio')) {
              audioChunks.push(payload.subarray(bodyStart));
            }
          }
        }
      }
    });

    onConnect = () => {
      if (settled) return;
      const wsKey = crypto.randomBytes(16).toString('base64');
      try {
        sock.write([
          `GET ${wsPath} HTTP/1.1`,
          'Host: speech.platform.bing.com',
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          'Pragma: no-cache',
          'Cache-Control: no-cache',
          'Accept-Encoding: identity',
          'Accept-Language: en-US,en;q=0.9',
          `Cookie: muid=${muid};`,
          'Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
          `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
          '', '',
        ].join('\r\n'));
      } catch (writeErr) {
        finish(writeErr);
      }
    };

    onData = (chunk) => {
      if (settled) return;
      if (!upgraded) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const idx = headerBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const respHead = headerBuf.subarray(0, idx).toString('utf8');
        const statusLine = respHead.split('\r\n')[0] || '';
        if (!statusLine.includes('101')) {
          finish(new Error(`Edge TTS upgrade rejected: ${statusLine}`));
          return;
        }
        upgraded = true;
        const tsStr = new Date().toString();
        const speechCfg = `X-Timestamp:${tsStr}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
          JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'true' },
                  outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
                },
              },
            },
          });
        try {
          sock.write(buildMaskedWsClientFrame(0x1, Buffer.from(speechCfg, 'utf8')));

          const reqId = crypto.randomUUID().replace(/-/g, '');
          const ssmlBody = buildEdgeSsmlBody({
            text,
            voice,
            rate,
            pitch,
            contour,
            breakMs,
            allowBreaks,
            allowContour,
          });
          const ssmlMsg = `X-RequestId:${reqId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${tsStr}\r\nPath:ssml\r\n\r\n${ssmlBody}`;
          sock.write(buildMaskedWsClientFrame(0x1, Buffer.from(ssmlMsg, 'utf8')));
        } catch (writeErr) {
          finish(writeErr);
          return;
        }

        const rest = headerBuf.subarray(idx + 4);
        headerBuf = Buffer.alloc(0);
        if (rest.length > 0 && !settled) feedWs(rest);
      } else {
        feedWs(chunk);
      }
    };

    onError = (err) => finish(err);
    onEnd = () => {
      if (!settled) finish(new Error('Edge TTS socket closed before turn.end'));
    };
    onClose = () => {
      if (!settled) finish(new Error('Edge TTS socket closed before turn.end'));
    };

    sock.on('connect', onConnect);
    sock.on('data', onData);
    sock.on('error', onError);
    sock.once('end', onEnd);
    sock.once('close', onClose);
  });
}

export function probeAudioDurationSec(audioPath = '', rawOpts = {}) {
  if (typeof audioPath !== 'string' || !audioPath.trim()) return 0;
  const opts = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const execImpl = typeof opts.execFileSyncImpl === 'function' ? opts.execFileSyncImpl : execFileSync;
  const timeout = Number.isFinite(Number(opts.ffprobeTimeoutMs ?? opts.timeoutMs)) && Number(opts.ffprobeTimeoutMs ?? opts.timeoutMs) > 0
    ? Math.round(Number(opts.ffprobeTimeoutMs ?? opts.timeoutMs))
    : 10000;
  try {
    const out = execImpl('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      audioPath,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout });
    const parsed = Number.parseFloat(String(out || '').trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function splitForGoogleTts(text, maxLen = 175) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const chunks = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > maxLen && cur) {
      chunks.push(cur);
      cur = w;
    } else {
      cur = (cur ? cur + ' ' : '') + w;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

function estimateWordTimingsFromText(text, totalMs) {
  const tokens = String(text || '').trim().split(/\s+/).filter(Boolean);
  const weights = tokens.map((t) => Math.max(2, t.replace(/[^\p{L}\p{N}]/gu, '').length));
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
  let cursor = 0;
  return tokens.map((tok, idx) => {
    const dur = Math.round((weights[idx] / totalWeight) * totalMs);
    const entry = { text: tok, offsetMs: cursor, durationMs: dur };
    cursor += dur;
    return entry;
  });
}

async function synthesizeGoogleFallbackSegment({
  text,
  outMp3Path,
  fetchImpl = fetch,
  execFileSyncImpl,
  ffprobeTimeoutMs,
  timeoutMs,
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    throw new Error('synthesizeGoogleFallbackSegment requires non-empty text');
  }
  const parts = splitForGoogleTts(cleanText, 175);
  if (parts.length === 0) {
    throw new Error('synthesizeGoogleFallbackSegment requires non-empty text');
  }
  const bufs = [];
  for (const part of parts) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=ru&client=tw-ob&q=${encodeURIComponent(part)}`;
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) {
      try { await r?.body?.cancel?.(); } catch {}
      throw new Error(`Google TTS HTTP ${r.status}`);
    }
    bufs.push(Buffer.from(await r.arrayBuffer()));
  }
  const merged = Buffer.concat(bufs);
  if (merged.length < 256) {
    throw new Error(`Google TTS returned empty/truncated audio (${merged.length} bytes)`);
  }
  fs.writeFileSync(outMp3Path, merged);
  const probeOpts = {
    ...(execFileSyncImpl ? { execFileSyncImpl } : {}),
    ...(ffprobeTimeoutMs !== undefined ? { ffprobeTimeoutMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  const probedSec = probeAudioDurationSec(outMp3Path, probeOpts);
  const estMs = Math.max(800, cleanText.split(/\s+/).filter(Boolean).length * 320);
  const durMs = probedSec > 0 ? Math.round(probedSec * 1000) : estMs;
  return {
    engine: 'google-tts-fallback',
    audioPath: outMp3Path,
    words: estimateWordTimingsFromText(cleanText, durMs),
    bytes: merged.length,
  };
}

const PS_SINGLE_QUOTE_RE = /(['\u2018\u2019\u201A\u201B])/g;
const PS_INVALID_PATH_CTRL_RE = /[\r\n\0]/;

export function buildWinRtTtsPowerShellScript(txtPath, wavPath, opts = {}) {
  const useEnvVars = Boolean(opts && typeof opts === 'object' && opts.useEnvVars);
  let txtExpr = '$env:AMR_WINRT_TXT_PATH';
  let wavExpr = '$env:AMR_WINRT_WAV_PATH';
  if (!useEnvVars) {
    const rawTxt = String(txtPath || '');
    const rawWav = String(wavPath || '');
    if (PS_INVALID_PATH_CTRL_RE.test(rawTxt) || PS_INVALID_PATH_CTRL_RE.test(rawWav)) {
      throw new Error('WinRT TTS path contains invalid control characters');
    }
    const safeTxt = rawTxt.replace(PS_SINGLE_QUOTE_RE, '$1$1');
    const safeWav = rawWav.replace(PS_SINGLE_QUOTE_RE, '$1$1');
    txtExpr = `'${safeTxt}'`;
    wavExpr = `'${safeWav}'`;
  }
  return `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime]
$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
$pavel = $synth.AllVoices | Where-Object { $_.Language -eq 'ru-RU' -and $_.Gender -eq 'Male' } | Select-Object -First 1
if (-not $pavel) { $pavel = $synth.AllVoices | Where-Object { $_.Language -like 'ru*' } | Select-Object -First 1 }
if ($pavel) { $synth.Voice = $pavel }
$synth.Options.SpeakingRate = 1.15
$text = Get-Content -Raw -Encoding UTF8 -LiteralPath ${txtExpr}
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod -and $_.GetGenericArguments().Count -eq 1 })[0]
$op = $synth.SynthesizeTextToStreamAsync($text)
$task = $asTask.MakeGenericMethod([Windows.Media.SpeechSynthesis.SpeechSynthesisStream]).Invoke($null, @($op))
$stream = $task.GetAwaiter().GetResult()
$reader = New-Object Windows.Storage.Streams.DataReader($stream)
$loadOp = $reader.LoadAsync([uint32]$stream.Size)
$loadTask = $asTask.MakeGenericMethod([uint32]).Invoke($null, @($loadOp))
$null = $loadTask.GetAwaiter().GetResult()
$bytes = New-Object byte[] $stream.Size
$reader.ReadBytes($bytes)
[System.IO.File]::WriteAllBytes(${wavExpr}, $bytes)
`;
}

function synthesizeWinRtFallbackSegment({
  text,
  outMp3Path,
  execFileSyncImpl = execFileSync,
  ffprobeTimeoutMs,
  timeoutMs,
}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    throw new Error('synthesizeWinRtFallbackSegment requires non-empty text');
  }
  const baseOut = /\.mp3$/i.test(outMp3Path) ? outMp3Path.replace(/\.mp3$/i, '') : outMp3Path;
  const wavPath = `${baseOut}.tmp.wav`;
  const txtPath = `${baseOut}.tmp.txt`;
  if (PS_INVALID_PATH_CTRL_RE.test(txtPath) || PS_INVALID_PATH_CTRL_RE.test(wavPath)) {
    throw new Error('WinRT TTS path contains invalid control characters');
  }
  try {
    fs.writeFileSync(txtPath, cleanText, 'utf8');
    const psScript = buildWinRtTtsPowerShellScript(txtPath, wavPath, { useEnvVars: true });
    execFileSyncImpl('powershell', ['-NoProfile', '-Command', psScript], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 30000,
      env: {
        ...process.env,
        AMR_WINRT_TXT_PATH: txtPath,
        AMR_WINRT_WAV_PATH: wavPath,
      },
    });
    execFileSyncImpl('ffmpeg', ['-y', '-i', wavPath, '-codec:a', 'libmp3lame', '-b:a', '96k', outMp3Path], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 30000,
    });
  } finally {
    try { fs.unlinkSync(wavPath); } catch {}
    try { fs.unlinkSync(txtPath); } catch {}
  }
  let outBytes = 0;
  try {
    outBytes = fs.statSync(outMp3Path).size;
  } catch {
    outBytes = 0;
  }
  if (outBytes < 256) {
    try { fs.unlinkSync(outMp3Path); } catch {}
    throw new Error(`WinRT TTS returned empty/truncated audio (${outBytes} bytes)`);
  }
  const probeOpts = {
    execFileSyncImpl,
    ...(ffprobeTimeoutMs !== undefined ? { ffprobeTimeoutMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  const probedSec = probeAudioDurationSec(outMp3Path, probeOpts);
  const estMs = Math.max(800, cleanText.split(/\s+/).filter(Boolean).length * 320);
  const durMs = probedSec > 0 ? Math.round(probedSec * 1000) : estMs;
  return {
    engine: 'winrt-pavel-fallback',
    audioPath: outMp3Path,
    words: estimateWordTimingsFromText(cleanText, durMs),
    bytes: outBytes,
  };
}

const INVALID_WIN_SEG_ID_RE = /[<>:"/\\|?*\x00-\x1f]/;
const TRAILING_DOT_SPACE_RE = /[. ]$/;
const WIN_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const DETERMINISTIC_FS_ERR_CODES = new Set(['EINVAL', 'ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EISDIR']);

/**
 * Synthesizes an array of Russian voiceover segments with Edge Neural TTS v2 (+ fallbacks)
 * and measures exact audio durations.
 */
export async function synthesizeRussianVoiceover(segments, outDir, rawOpts = {}) {
  const segList = Array.isArray(segments) ? segments : [];
  const options = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const voice = options.voice || 'ru-RU-DmitryNeural';
  const rate = options.rate || '+12%';
  const pitch = options.pitch || '+0Hz';
  const fetchImpl = options.fetchImpl || fetch;
  if (typeof outDir !== 'string' || !outDir.trim()) {
    throw new Error('synthesizeRussianVoiceover requires a valid outDir');
  }
  const resolvedOutDir = path.resolve(outDir);
  fs.mkdirSync(resolvedOutDir, { recursive: true });

  const nowSec = () => Math.floor(Date.now() / 1000);
  let clockOffsetSec = 0;
  try {
    const fetchedSec = await fetchEdgeServerUnixSec(fetchImpl);
    if (Number.isFinite(fetchedSec)) {
      clockOffsetSec = fetchedSec - nowSec();
    }
  } catch {
    clockOffsetSec = 0;
  }

  const results = [];
  for (const seg of segList) {
    if (!seg || typeof seg !== 'object' || !seg.id) continue;
    const segId = String(seg.id).trim();
    if (
      !segId ||
      segId === '.' ||
      segId === '..' ||
      INVALID_WIN_SEG_ID_RE.test(segId) ||
      TRAILING_DOT_SPACE_RE.test(segId) ||
      WIN_RESERVED_DEVICE_RE.test(segId)
    ) {
      throw new Error(`Invalid voiceover segment id: "${seg.id}"`);
    }
    const mp3Path = path.resolve(resolvedOutDir, `${segId}.mp3`);
    const relOut = path.relative(resolvedOutDir, mp3Path);
    if (!relOut || relOut.startsWith('..') || path.isAbsolute(relOut) || relOut.includes(path.sep)) {
      throw new Error(`Segment path escapes outDir: "${segId}"`);
    }
    const useSsmlExtras = Boolean(seg.allowSsmlBreaks ?? options.allowSsmlBreaks);
    const rawSegText = normalizeRussianVoiceoverText(
      stripControlTagsBeforePauseSplit(String(seg.ttsText || seg.text || '').trim(), {
        breathAsPause: useSsmlExtras,
      })
    );
    const plainSegText = stripTtsMarkersForPlainText(rawSegText);
    if (!rawSegText || !plainSegText) {
      throw new Error(`Voiceover segment "${segId}" requires non-empty text`);
    }
    const segText = useSsmlExtras ? rawSegText : plainSegText;
    const segRate = seg.rate || rate;
    const segPitch = seg.pitch || pitch;
    const segContour = useSsmlExtras ? (seg.contour || options.contour || '') : '';
    const segBreakMs = seg.breakMs || options.breakMs || 110;
    let res = null;
    let lastEdgeErr = null;
    const maxEdgeAttempts = Number.isInteger(options.maxEdgeAttempts) && options.maxEdgeAttempts > 0
      ? options.maxEdgeAttempts
      : 6;
    for (let attempt = 1; attempt <= maxEdgeAttempts; attempt++) {
      try {
        const currentServerUnixSec = nowSec() + clockOffsetSec;
        res = await synthesizeEdgeNeuralSegment({
          text: segText,
          outMp3Path: mp3Path,
          voice,
          rate: segRate,
          pitch: segPitch,
          contour: attempt === 1 ? segContour : '',
          breakMs: segBreakMs,
          allowBreaks: useSsmlExtras && attempt <= 2,
          allowContour: useSsmlExtras && attempt === 1,
          serverUnixSec: currentServerUnixSec,
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.connectFn ? { connectFn: options.connectFn } : {}),
          fetchImpl,
        });
        break;
      } catch (edgeErr) {
        lastEdgeErr = edgeErr;
        if (DETERMINISTIC_FS_ERR_CODES.has(edgeErr?.code)) {
          throw edgeErr;
        }
        // Refresh clock offset if Edge rejected Sec-MS-GEC with 403/upgrade error
        if (attempt < maxEdgeAttempts && /\b403\b|upgrade/i.test(String(edgeErr?.message || ''))) {
          try {
            const refreshedSec = await fetchEdgeServerUnixSec(fetchImpl);
            if (Number.isFinite(refreshedSec)) {
              clockOffsetSec = refreshedSec - nowSec();
            }
          } catch {}
        }
        if (attempt < maxEdgeAttempts && !options.connectFn) {
          await new Promise((r) => setTimeout(r, 350 * attempt));
        }
      }
    }
    if (!res) {
      const plainFallbackText = plainSegText;
      const fallbackProbeOpts = {
        ...(options.execFileSyncImpl ? { execFileSyncImpl: options.execFileSyncImpl } : {}),
        ...(options.ffprobeTimeoutMs !== undefined ? { ffprobeTimeoutMs: options.ffprobeTimeoutMs } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      };
      let googleErr = null;
      let winRtErr = null;
      try {
        res = await synthesizeGoogleFallbackSegment({
          text: plainFallbackText,
          outMp3Path: mp3Path,
          fetchImpl,
          ...fallbackProbeOpts,
        });
      } catch (err) {
        googleErr = err;
        const targetPlatform = options.platform || process.platform;
        if (targetPlatform === 'win32') {
          try {
            res = synthesizeWinRtFallbackSegment({
              text: plainFallbackText,
              outMp3Path: mp3Path,
              ...fallbackProbeOpts,
            });
          } catch (wErr) {
            winRtErr = wErr;
          }
        }
      }
      if (!res) {
        const parts = [
          `Edge TTS: ${lastEdgeErr?.message || 'failed'}`,
          `Google TTS: ${googleErr?.message || 'failed'}`,
        ];
        if (winRtErr) {
          parts.push(`WinRT TTS: ${winRtErr.message || String(winRtErr)}`);
        }
        const combinedErr = new Error(`All TTS engines failed for segment "${segId}" (${parts.join('; ')})`);
        combinedErr.edgeError = lastEdgeErr;
        combinedErr.googleError = googleErr;
        if (winRtErr) combinedErr.winRtError = winRtErr;
        throw combinedErr;
      }
      res.fallbackReason = lastEdgeErr?.message || 'edge_tts_failed';
    }
    if (segList.length > 1 && !options.connectFn) {
      await new Promise((r) => setTimeout(r, 320));
    }

    const durationSec = probeAudioDurationSec(mp3Path, options);
    results.push({
      id: segId,
      displayText: seg.displayText || seg.text,
      ttsText: segText,
      durationSec,
      ...res,
    });
  }
  return results;
}
