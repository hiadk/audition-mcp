/*
 * Audition MCP - audio file analysis (WAV / RF64 / BWF, PCM or float).
 *
 * Gives the model "ears": levels, loudness (ITU-R BS.1770 / EBU R 128 integrated),
 * clipping, DC offset, where the silences are and a coarse level envelope.
 * Pure JavaScript, streams the file, no dependencies.
 */
import fs from 'node:fs';

const CHUNK_FRAMES = 65536;

function db(x) { return x > 0 ? 20 * Math.log10(x) : -Infinity; }
function round(x, digits = 2) { if (!isFinite(x)) return null; const p = 10 ** digits; return Math.round(x * p) / p; }

// ---------------------------------------------------------------------------- header
export function readWavHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(12);
    const got = fs.readSync(fd, head, 0, 12, 0);
    const riff = head.toString('latin1', 0, 4);
    if (got < 12 || (riff !== 'RIFF' && riff !== 'RF64' && riff !== 'BW64') || head.toString('latin1', 8, 12) !== 'WAVE') {
      throw new Error('Not a WAV file. This tool reads WAV (PCM or float); export a WAV copy from Audition first, or pass "document" instead of "path".');
    }
    let offset = 12, fmt = null, dataOffset = -1, dataSize = 0, ds64Data = 0n;
    const hdr = Buffer.alloc(8);
    while (offset + 8 <= size) {
      if (fs.readSync(fd, hdr, 0, 8, offset) < 8) break;
      const id = hdr.toString('latin1', 0, 4);
      let chunkSize = hdr.readUInt32LE(4);
      if (id === 'ds64') {
        const b = Buffer.alloc(28);
        fs.readSync(fd, b, 0, 28, offset + 8);
        ds64Data = b.readBigUInt64LE(8);
      } else if (id === 'fmt ') {
        const b = Buffer.alloc(Math.min(chunkSize, 40));
        fs.readSync(fd, b, 0, b.length, offset + 8);
        let tag = b.readUInt16LE(0);
        const channels = b.readUInt16LE(2), sampleRate = b.readUInt32LE(4), blockAlign = b.readUInt16LE(12), bits = b.readUInt16LE(14);
        if (tag === 0xfffe && b.length >= 26) tag = b.readUInt16LE(24);   // WAVE_FORMAT_EXTENSIBLE: real format is in the sub-format GUID
        fmt = { tag, channels, sampleRate, blockAlign, bits };
      } else if (id === 'data') {
        dataOffset = offset + 8;
        dataSize = chunkSize === 0xffffffff && ds64Data > 0n ? Number(ds64Data) : chunkSize;
        if (dataSize === 0 || dataOffset + dataSize > size) dataSize = size - dataOffset;   // unfinished or streamed file
        break;
      }
      if (chunkSize === 0xffffffff) break;
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    if (!fmt) throw new Error('WAV file has no format chunk.');
    if (dataOffset < 0) throw new Error('WAV file has no audio data chunk.');
    if (fmt.tag !== 1 && fmt.tag !== 3) throw new Error('Unsupported WAV encoding (format tag ' + fmt.tag + '). Only PCM and IEEE float are supported.');
    if (!fmt.channels || !fmt.sampleRate || !fmt.blockAlign) throw new Error('WAV header is damaged.');
    const bytesPerSample = fmt.blockAlign / fmt.channels;
    if (![1, 2, 3, 4, 8].includes(bytesPerSample)) throw new Error('Unsupported sample size: ' + fmt.bits + ' bit.');
    return {
      sampleRate: fmt.sampleRate, channels: fmt.channels, bitDepth: fmt.bits, float: fmt.tag === 3, bytesPerSample,
      blockAlign: fmt.blockAlign, dataOffset, frames: Math.floor(dataSize / fmt.blockAlign), fileSize: size
    };
  } finally {
    fs.closeSync(fd);
  }
}

// Decodes interleaved sample bytes into Float64 in [-1, 1].
function makeDecoder(h) {
  const n = h.bytesPerSample;
  if (h.float && n === 4) return (buf, pos) => buf.readFloatLE(pos);
  if (h.float && n === 8) return (buf, pos) => buf.readDoubleLE(pos);
  if (n === 1) return (buf, pos) => (buf[pos] - 128) / 128;
  if (n === 2) return (buf, pos) => buf.readInt16LE(pos) / 32768;
  if (n === 3) return (buf, pos) => ((buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16)) << 8 >> 8) / 8388608;
  return (buf, pos) => buf.readInt32LE(pos) / 2147483648;
}

// --------------------------------------------------------------- BS.1770 K-weighting
function kWeighting(fs_) {
  // Stage 1: high shelf, stage 2: high pass (coefficients as derived for arbitrary sample rates).
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  let K = Math.tan(Math.PI * f0 / fs_);
  const Vh = 10 ** (G / 20), Vb = Vh ** 0.4996667741545416;
  let a0 = 1 + K / Q + K * K;
  const s1 = { b0: (Vh + Vb * K / Q + K * K) / a0, b1: 2 * (K * K - Vh) / a0, b2: (Vh - Vb * K / Q + K * K) / a0, a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
  f0 = 38.13547087602444; Q = 0.5003270373238773;
  K = Math.tan(Math.PI * f0 / fs_);
  a0 = 1 + K / Q + K * K;
  const s2 = { b0: 1, b1: -2, b2: 1, a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
  return [s1, s2];
}

function channelWeight(index, channels) {
  if (channels <= 2) return 1;
  if (channels >= 6) { if (index === 3) return 0; if (index === 4 || index === 5) return 1.41; }
  return 1;
}

// ------------------------------------------------------------------------------ main
export function analyzeWav(file, options = {}) {
  const h = readWavHeader(file);
  const silenceDb = options.silenceThresholdDb ?? -50;
  const minSilence = (options.minSilenceMs ?? 300) / 1000;
  const wantLoudness = options.loudness !== false;
  const maxRegions = options.maxRegions ?? 200;
  const envelopePoints = Math.max(0, Math.min(options.envelopePoints ?? 100, 2000));

  const ch = h.channels, sr = h.sampleRate, frames = h.frames;
  const decode = makeDecoder(h);
  const peak = new Float64Array(ch), peakAt = new Float64Array(ch), sumSq = new Float64Array(ch), sum = new Float64Array(ch);
  const clipped = new Float64Array(ch);
  const clipLevel = h.float ? 1.0 : 1 - 1.5 / (2 ** (h.bitDepth - 1));

  // loudness state
  const [s1, s2] = kWeighting(sr);
  const z = new Float64Array(ch * 4);                 // two biquad stages x two delays, per channel
  const weights = Array.from({ length: ch }, (_, c) => channelWeight(c, ch));
  const hop = Math.round(sr * 0.1), blockHops = 4;    // 400 ms blocks, 75 % overlap
  const hopEnergy = [];                               // weighted mean square per 100 ms hop
  let hopAcc = 0, hopCount = 0;

  // silence / envelope state: 10 ms windows of the loudest channel
  const win = Math.max(1, Math.round(sr * 0.01));
  const winLevels = new Float32Array(Math.ceil(frames / win) + 1);
  let winAcc = 0, winCount = 0, winIndex = 0;

  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(CHUNK_FRAMES * h.blockAlign);
  try {
    let frame = 0;
    while (frame < frames) {
      const want = Math.min(CHUNK_FRAMES, frames - frame);
      const got = fs.readSync(fd, buf, 0, want * h.blockAlign, h.dataOffset + frame * h.blockAlign);
      const n = Math.floor(got / h.blockAlign);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) {
        let loud = 0, weighted = 0;
        const base = i * h.blockAlign;
        for (let c = 0; c < ch; c++) {
          const x = decode(buf, base + c * h.bytesPerSample);
          const a = x < 0 ? -x : x;
          if (a > peak[c]) { peak[c] = a; peakAt[c] = frame + i; }
          if (a >= clipLevel) clipped[c]++;
          sumSq[c] += x * x;
          sum[c] += x;
          if (a > loud) loud = a;
          if (wantLoudness) {
            const o = c * 4;
            // transposed direct form II, stage 1 then stage 2
            const y1 = s1.b0 * x + z[o];
            z[o] = s1.b1 * x - s1.a1 * y1 + z[o + 1];
            z[o + 1] = s1.b2 * x - s1.a2 * y1;
            const y2 = s2.b0 * y1 + z[o + 2];
            z[o + 2] = s2.b1 * y1 - s2.a1 * y2 + z[o + 3];
            z[o + 3] = s2.b2 * y1 - s2.a2 * y2;
            weighted += weights[c] * y2 * y2;
          }
        }
        winAcc += loud * loud;
        if (++winCount === win) { winLevels[winIndex++] = Math.sqrt(winAcc / win); winAcc = 0; winCount = 0; }
        if (wantLoudness) {
          hopAcc += weighted;
          if (++hopCount === hop) { hopEnergy.push(hopAcc / hop); hopAcc = 0; hopCount = 0; }
        }
      }
      frame += n;
    }
    if (winCount > 0) winLevels[winIndex++] = Math.sqrt(winAcc / winCount);
  } finally {
    fs.closeSync(fd);
  }

  const duration = frames / sr;
  const result = {
    file,
    format: { sampleRate: sr, channels: ch, bitDepth: h.bitDepth, encoding: h.float ? 'float' : 'pcm', frames, duration: round(duration, 4) }
  };

  let overallPeak = 0, overallPeakAt = 0, totalSq = 0, totalClipped = 0;
  const perChannel = [];
  for (let c = 0; c < ch; c++) {
    if (peak[c] > overallPeak) { overallPeak = peak[c]; overallPeakAt = peakAt[c]; }
    totalSq += sumSq[c];
    totalClipped += clipped[c];
    perChannel.push({
      channel: c + 1, peakDb: round(db(peak[c])), rmsDb: round(db(Math.sqrt(sumSq[c] / Math.max(1, frames)))),
      dcOffset: round(sum[c] / Math.max(1, frames), 5), clippedSamples: clipped[c]
    });
  }
  result.peakDb = round(db(overallPeak));
  result.peakTime = round(overallPeakAt / sr, 3);
  result.rmsDb = round(db(Math.sqrt(totalSq / Math.max(1, frames * ch))));
  result.clippedSamples = totalClipped;
  result.silent = overallPeak === 0;
  if (ch > 1) result.channels = perChannel;
  else result.dcOffset = perChannel[0].dcOffset;

  // integrated loudness with absolute (-70 LUFS) and relative (-10 LU) gating
  if (wantLoudness) {
    const blocks = [];
    for (let i = 0; i + blockHops <= hopEnergy.length; i++) {
      let e = 0;
      for (let k = 0; k < blockHops; k++) e += hopEnergy[i + k];
      blocks.push(e / blockHops);
    }
    const toLufs = (ms) => -0.691 + 10 * Math.log10(ms);
    const abs = blocks.filter((ms) => ms > 0 && toLufs(ms) > -70);
    if (abs.length) {
      const rel = toLufs(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
      const gated = abs.filter((ms) => toLufs(ms) > rel);
      result.loudnessLufs = gated.length ? round(toLufs(gated.reduce((a, b) => a + b, 0) / gated.length)) : null;
      const sorted = abs.map(toLufs).sort((a, b) => a - b);
      result.loudestMomentLufs = round(sorted[sorted.length - 1]);
    } else {
      result.loudnessLufs = null;
      if (duration < 0.4) result.loudnessNote = 'Shorter than 0.4 s: too short to measure integrated loudness.';
    }
  }

  // silences: runs of 10 ms windows below the threshold
  const threshold = 10 ** (silenceDb / 20);
  const silences = [];
  let runStart = -1;
  const total = winIndex;
  for (let i = 0; i <= total; i++) {
    const quiet = i < total && winLevels[i] < threshold;
    if (quiet && runStart < 0) runStart = i;
    if (!quiet && runStart >= 0) {
      const start = runStart * win / sr, end = Math.min(duration, i * win / sr);
      if (end - start >= minSilence) silences.push({ start: round(start, 3), end: round(end, 3), duration: round(end - start, 3) });
      runStart = -1;
    }
  }
  const silentTotal = silences.reduce((a, s) => a + s.duration, 0);
  result.silence = {
    thresholdDb: silenceDb, minDuration: minSilence, count: silences.length, totalDuration: round(silentTotal, 3),
    regions: silences.slice(0, maxRegions)
  };
  if (silences.length > maxRegions) result.silence.note = (silences.length - maxRegions) + ' more regions not listed; raise max_regions or min_silence_ms.';
  // the mirror image: where the sound is
  const sound = [];
  let cursor = 0;
  for (const s of silences) { if (s.start - cursor > 0.0005) sound.push({ start: round(cursor, 3), end: s.start }); cursor = s.end; }
  if (duration - cursor > 0.0005) sound.push({ start: round(cursor, 3), end: round(duration, 3) });
  result.sound = { count: sound.length, regions: sound.slice(0, maxRegions) };
  if (sound.length) { result.leadingSilence = sound[0].start; result.trailingSilence = round(duration - sound[sound.length - 1].end, 3); }

  // coarse envelope: RMS in dB over equal slices of the file
  if (envelopePoints > 0 && total > 0) {
    const points = Math.min(envelopePoints, total);
    const per = total / points, rms = [];
    for (let p = 0; p < points; p++) {
      const a = Math.floor(p * per), b = Math.max(a + 1, Math.floor((p + 1) * per));
      let acc = 0;
      for (let i = a; i < b && i < total; i++) acc += winLevels[i] * winLevels[i];
      const v = db(Math.sqrt(acc / (b - a)));
      rms.push(isFinite(v) ? Math.max(-120, Math.round(v * 10) / 10) : -120);
    }
    result.envelope = { step: round(duration / points, 4), rmsDb: rms };
  }
  return result;
}
