import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  analyzeWavBufferAcousticMetrics,
  auditMasteredAudioTrack,
  auditVoiceoverAudio,
  buildFfmpegMixArgs,
  encodeStereoPcm16Wav,
  resolveCueAudioAsset,
  resolveTimelineCuesRoundRobin,
  synthesizeProceduralWavBuffer,
} from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const COMPOSE_SFX_SCRIPT = path.join(REPO_ROOT, 'skills', 'programmatic-video-studio', 'scripts', 'compose-video-sfx.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildCustomBitDepthWav({ audioFormat = 1, channels = 1, sampleRate = 48000, bitsPerSample = 24, sampleFrames = 480 }) {
  const bytesPerSample = Math.max(1, bitsPerSample / 8);
  const dataSize = sampleFrames * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(audioFormat, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function makeContinuousToneStereoWav(durationSec = 4.0, freqHz = 220, amplitude = 0.25, sampleRate = 48000) {
  const n = Math.round(durationSec * sampleRate);
  const left = new Float64Array(n);
  const right = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const s = Math.sin(2 * Math.PI * freqHz * t) * amplitude;
    left[i] = s;
    right[i] = s;
  }
  return encodeStereoPcm16Wav(left, right, sampleRate);
}

function computeStereoSliceRmsDb(wavBuf, startSec, endSec) {
  let pos = 12;
  let channels = 2;
  let sampleRate = 48000;
  let dataOffset = 44;
  let dataLength = Math.max(0, wavBuf.length - 44);
  while (pos + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', pos, pos + 4);
    const sz = wavBuf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 24 <= wavBuf.length) {
      channels = wavBuf.readUInt16LE(pos + 10) || 2;
      sampleRate = wavBuf.readUInt32LE(pos + 12) || 48000;
    } else if (id === 'data') {
      dataOffset = pos + 8;
      dataLength = Math.min(sz, wavBuf.length - dataOffset);
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  const totalFrames = Math.floor(dataLength / (2 * channels));
  const f0 = Math.max(0, Math.min(totalFrames, Math.floor(startSec * sampleRate)));
  const f1 = Math.max(f0, Math.min(totalFrames, Math.floor(endSec * sampleRate)));
  let sumSq = 0;
  let count = 0;
  for (let f = f0; f < f1; f++) {
    for (let ch = 0; ch < channels; ch++) {
      const s = wavBuf.readInt16LE(dataOffset + (f * channels + ch) * 2) / 32768;
      sumSq += s * s;
      count++;
    }
  }
  const rms = Math.sqrt(sumSq / Math.max(1, count));
  return 20 * Math.log10(Math.max(1e-7, rms));
}

test('AUD-131: auditVoiceoverAudio and auditMasteredAudioTrack reject corrupt/empty/unsupported WAVs and directories', () => {
  const tmpDir = makeTempDir('wave02-aud131-');
  try {
    // 1. 0-byte WAV
    const emptyWav = path.join(tmpDir, 'empty.wav');
    fs.writeFileSync(emptyWav, Buffer.alloc(0));
    const emptyRes = auditVoiceoverAudio(emptyWav);
    assert.equal(emptyRes.ok, false);
    assert.ok(emptyRes.issues.includes('invalid_wav_buffer'));

    // 2. Truncated WAV (< 44 bytes)
    const truncWav = path.join(tmpDir, 'trunc.wav');
    fs.writeFileSync(truncWav, Buffer.from('RIFF\x10\x00\x00\x00WAVEfmt ', 'ascii'));
    const truncRes = auditVoiceoverAudio(truncWav);
    assert.equal(truncRes.ok, false);
    assert.ok(truncRes.issues.includes('invalid_wav_buffer'));

    // 3. Non-RIFF file with .wav extension
    const nonRiffWav = path.join(tmpDir, 'not-riff.wav');
    fs.writeFileSync(nonRiffWav, Buffer.from('OggS' + 'A'.repeat(64), 'ascii'));
    const nonRiffRes = auditVoiceoverAudio(nonRiffWav);
    assert.equal(nonRiffRes.ok, false);
    assert.ok(nonRiffRes.issues.includes('not_riff_wave'));

    // 4. 24-bit PCM WAV
    const pcm24Wav = path.join(tmpDir, 'pcm24.wav');
    fs.writeFileSync(pcm24Wav, buildCustomBitDepthWav({ audioFormat: 1, bitsPerSample: 24 }));
    const pcm24Res = auditVoiceoverAudio(pcm24Wav);
    assert.equal(pcm24Res.ok, false);
    assert.ok(pcm24Res.issues.includes('unsupported_wav_pcm'));

    // 5. 32-bit IEEE float WAV
    const float32Wav = path.join(tmpDir, 'float32.wav');
    fs.writeFileSync(float32Wav, buildCustomBitDepthWav({ audioFormat: 3, bitsPerSample: 32 }));
    const float32Res = auditVoiceoverAudio(float32Wav);
    assert.equal(float32Res.ok, false);
    assert.ok(float32Res.issues.includes('unsupported_wav_pcm'));

    // 6. Directory path ending in .wav must NOT throw EISDIR in either auditor
    const dirWav = path.join(tmpDir, 'dir-as-vo.wav');
    fs.mkdirSync(dirWav, { recursive: true });
    const voDirRes = auditVoiceoverAudio(dirWav);
    assert.equal(voDirRes.ok, false);
    assert.deepEqual(voDirRes.issues, ['missing_voiceover_file']);

    const masterDirRes = auditMasteredAudioTrack(dirWav, { expectedDurationSec: 2.0 });
    assert.equal(masterDirRes.ok, false);
    assert.deepEqual(masterDirRes.issues, ['missing_master_audio_file']);

    // 7. Non-WAV directory path must also return missing_voiceover_file cleanly
    const plainDir = path.join(tmpDir, 'plain-dir');
    fs.mkdirSync(plainDir, { recursive: true });
    const plainDirRes = auditVoiceoverAudio(plainDir);
    assert.equal(plainDirRes.ok, false);
    assert.deepEqual(plainDirRes.issues, ['missing_voiceover_file']);

    // 8. CLI gate blocks corrupt WAV voiceover
    const htmlFile = path.join(tmpDir, 'comp.html');
    fs.writeFileSync(htmlFile, '<div data-composition-id="demo" data-duration="2" data-sfx="click" data-start="0.2"></div>', 'utf8');
    let cliFailed = false;
    try {
      execFileSync(
        process.execPath,
        [COMPOSE_SFX_SCRIPT, '--cues', htmlFile, '--voiceover', nonRiffWav, '--out-dir', path.join(tmpDir, 'cli-out'), '--json'],
        { encoding: 'utf8', windowsHide: true }
      );
    } catch (err) {
      cliFailed = true;
      const parsed = JSON.parse(String(err.stdout || '{}'));
      assert.equal(parsed.ok, false);
      assert.equal(parsed.voiceoverAudit?.ok, false);
      assert.ok(parsed.voiceoverAudit?.issues?.includes('not_riff_wave'));
    }
    assert.equal(cliFailed, true, 'CLI must reject corrupt WAV voiceover');

    // 9. Valid 16-bit PCM WAV still passes
    const goodVo = path.join(tmpDir, 'good-vo.wav');
    fs.writeFileSync(goodVo, synthesizeProceduralWavBuffer('riser', { stereo: true, durationSec: 1.0 }));
    const goodRes = auditVoiceoverAudio(goodVo, { expectedAtempo: 1.0 });
    assert.equal(goodRes.ok, true);
    assert.deepEqual(goodRes.issues, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-132: procedural synth cues synthesize at unity gain so buildFfmpegMixArgs applies cue gain exactly once', () => {
  const tmpDir = makeTempDir('wave02-aud132-');
  try {
    const outDir = path.join(tmpDir, 'sfx');
    const unityCue = resolveCueAudioAsset(
      { timeSec: 0.2, kind: 'click', label: 'u1', gain: 1.0 },
      { outDir, seed: 7, variantIndex: 0, stereo: true, pan: 0, preferEarshot: false }
    );
    const halfCue = resolveCueAudioAsset(
      { timeSec: 0.4, kind: 'click', label: 'h1', gain: 0.5 },
      { outDir, seed: 7, variantIndex: 0, stereo: true, pan: 0, preferEarshot: false }
    );
    const boostCue = resolveCueAudioAsset(
      { timeSec: 0.6, kind: 'click', label: 'b1', gain: 1.4 },
      { outDir, seed: 7, variantIndex: 0, stereo: true, pan: 0, preferEarshot: false }
    );

    assert.equal(unityCue.engine, 'builtin_pcm_synth');
    assert.equal(halfCue.engine, 'builtin_pcm_synth');
    assert.equal(boostCue.engine, 'builtin_pcm_synth');

    // Cue metadata preserves requested gain for buildFfmpegMixArgs
    assert.equal(unityCue.gain, 1.0);
    assert.equal(halfCue.gain, 0.5);
    assert.equal(boostCue.gain, 1.4);

    // Underlying WAV files must all be synthesized at unity (-3 dBFS peak), never pre-scaled by cue gain
    const unityMetrics = analyzeWavBufferAcousticMetrics(fs.readFileSync(unityCue.filePath));
    const halfMetrics = analyzeWavBufferAcousticMetrics(fs.readFileSync(halfCue.filePath));
    const boostMetrics = analyzeWavBufferAcousticMetrics(fs.readFileSync(boostCue.filePath));
    assert.ok(Math.abs(halfMetrics.peakDb - unityMetrics.peakDb) < 0.05, `Expected unity WAV peak for gain=0.5, got ${halfMetrics.peakDb} vs ${unityMetrics.peakDb}`);
    assert.ok(Math.abs(boostMetrics.peakDb - unityMetrics.peakDb) < 0.05, `Expected unity WAV peak for gain=1.4, got ${boostMetrics.peakDb} vs ${unityMetrics.peakDb}`);

    // Round-robin fallback branch (builtin_pcm_synth_rr) must also synthesize at unity gain
    const packDir = path.join(tmpDir, 'single-pack');
    fs.mkdirSync(packDir, { recursive: true });
    fs.writeFileSync(path.join(packDir, 'click_01.wav'), synthesizeProceduralWavBuffer('click', { stereo: true, variantIndex: 0 }));

    const rrResolved = resolveTimelineCuesRoundRobin(
      [
        { timeSec: 0.1, kind: 'click', label: 'rr1', gain: 0.3 },
        { timeSec: 0.8, kind: 'click', label: 'rr2', gain: 0.3 },
      ],
      { outDir: path.join(tmpDir, 'rr-out'), sfxPackDir: packDir, preferEarshot: false }
    );
    assert.equal(rrResolved[0].engine, 'sfx_pack');
    assert.equal(rrResolved[1].engine, 'builtin_pcm_synth_rr');
    assert.equal(rrResolved[1].gain, 0.3);
    const rrSynthMetrics = analyzeWavBufferAcousticMetrics(fs.readFileSync(rrResolved[1].filePath));
    assert.ok(
      Math.abs(rrSynthMetrics.peakDb - unityMetrics.peakDb) < 0.2,
      `Expected unity WAV peak (~-3 dBFS) in builtin_pcm_synth_rr fallback, got ${rrSynthMetrics.peakDb} dBFS`
    );

    // buildFfmpegMixArgs applies each cue's gain exactly once via volume=
    const mix = buildFfmpegMixArgs({
      cueFiles: [unityCue, halfCue, boostCue, rrResolved[1]],
      outputWavPath: path.join(tmpDir, 'mix.wav'),
    });
    assert.equal(mix.ok, true);
    const fc = mix.args[mix.args.indexOf('-filter_complex') + 1];
    assert.doesNotMatch(fc, /\[0:a\][^;]*volume=/, 'unity cue must omit volume filter');
    assert.match(fc, /\[1:a\][^;]*,volume=0\.500\[s1\]/);
    assert.match(fc, /\[2:a\][^;]*,volume=1\.400\[s2\]/);
    assert.match(fc, /\[3:a\][^;]*,volume=0\.300\[s3\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-130: buildFfmpegMixArgs pads sidechain branch so music outro is not truncated at voiceover EOF', () => {
  const tmpDir = makeTempDir('wave02-aud130-');
  try {
    const voShortPath = path.join(tmpDir, 'vo-1.5s.wav');
    const musLongPath = path.join(tmpDir, 'music-4.0s.wav');
    const outLongPath = path.join(tmpDir, 'mix-long.wav');
    fs.writeFileSync(voShortPath, makeContinuousToneStereoWav(1.5, 440, 0.35));
    fs.writeFileSync(musLongPath, makeContinuousToneStereoWav(4.0, 220, 0.25));

    const mixPlan = buildFfmpegMixArgs({
      voiceoverPath: voShortPath,
      musicPath: musLongPath,
      outputWavPath: outLongPath,
      preset: 'shorts',
      durationSec: 4.0,
      musicFadeInSec: 0.1,
      musicFadeOutSec: 0.2,
      padToDuration: false,
    });
    assert.equal(mixPlan.ok, true);
    const fc = mixPlan.args[mixPlan.args.indexOf('-filter_complex') + 1];
    assert.match(fc, /asplit=2\[vo_mix\]\[vo_sc\]/);
    assert.match(fc, /\[vo_sc\]apad\[vo_sc_pad\]/);
    assert.match(fc, /\[mus_pre\]\[vo_sc_pad\]sidechaincompress=/);
    assert.equal(fc.includes('[mus_pre][vo_sc]sidechaincompress'), false);

    // Live FFmpeg check when ffmpeg is available
    const probe = spawnSync('ffmpeg', ['-version'], { windowsHide: true, timeout: 5000, encoding: 'utf8' });
    if (probe.status === 0) {
      const ffLong = spawnSync('ffmpeg', mixPlan.args, { windowsHide: true, timeout: 15000, encoding: 'utf8' });
      assert.equal(ffLong.status, 0, `FFmpeg failed: ${ffLong.stderr}`);
      const longBuf = fs.readFileSync(outLongPath);
      const longAudit = auditMasteredAudioTrack(longBuf, { expectedDurationSec: 4.0, maxDesyncSec: 0.25 });
      assert.equal(longAudit.ok, true, `Expected 4.0s mastered track without truncation: ${JSON.stringify(longAudit)}`);
      assert.ok(longAudit.metrics.durationSec >= 3.8, `Music bus truncated early at ${longAudit.metrics.durationSec}s`);

      // Verify music outro after VO EOF (2.2s..3.5s) is audible and not dead silence
      const outroRmsDb = computeStereoSliceRmsDb(longBuf, 2.2, 3.5);
      assert.ok(outroRmsDb > -35, `Expected audible music outro after VO EOF, got ${outroRmsDb.toFixed(2)} dBFS`);

      // Counterfactual: VO longer than music (3.0s VO + 1.5s music) must terminate cleanly without hanging
      const voLongPath = path.join(tmpDir, 'vo-3.0s.wav');
      const musShortPath = path.join(tmpDir, 'music-1.5s.wav');
      const outVoLongPath = path.join(tmpDir, 'mix-volong.wav');
      fs.writeFileSync(voLongPath, makeContinuousToneStereoWav(3.0, 440, 0.35));
      fs.writeFileSync(musShortPath, makeContinuousToneStereoWav(1.5, 220, 0.25));
      const revPlan = buildFfmpegMixArgs({
        voiceoverPath: voLongPath,
        musicPath: musShortPath,
        outputWavPath: outVoLongPath,
        preset: 'shorts',
        durationSec: 3.0,
        padToDuration: false,
      });
      const ffRev = spawnSync('ffmpeg', revPlan.args, { windowsHide: true, timeout: 15000, encoding: 'utf8' });
      assert.equal(ffRev.status, 0, `FFmpeg failed on VO > music: ${ffRev.stderr}`);
      const revAudit = auditMasteredAudioTrack(fs.readFileSync(outVoLongPath), { expectedDurationSec: 3.0, maxDesyncSec: 0.25 });
      assert.equal(revAudit.ok, true, `Expected 3.0s mastered track when VO > music: ${JSON.stringify(revAudit)}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
