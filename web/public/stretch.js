// Speed without the chipmunk effect.
//
// Playing an AudioBuffer faster with playbackRate also raises its pitch
// (2x speed = one octave up). Instead we time-stretch the samples with
// WSOLA (waveform-similarity overlap-add): the audio is cut into short
// overlapping frames that are laid down closer together (faster) or
// further apart (slower), and each frame is nudged a few milliseconds so
// its waveform lines up with the one before it. Pitch and voice stay the
// same; only the tempo changes. The result plays at playbackRate 1.
//
// Pure JS, no dependencies, works in the browser and in Node (for tests).

const FRAME_MS = 30;   // frame length; ~2-4 pitch periods of a speaking voice
const SEEK_MS = 12;    // how far a frame may move to line up (> one pitch period of a low voice)
const COARSE = 4;      // the alignment search first looks at every 4th sample

// Stretch one channel of samples to play `rate` times faster.
// Returns a new Float32Array about input.length / rate long.
export function stretchSamples(input, sampleRate, rate) {
  if (!(rate > 0) || Math.abs(rate - 1) < 1e-3) return Float32Array.from(input);
  const N = Math.max(64, Math.round((sampleRate * FRAME_MS) / 1000) & ~1);
  const Hs = N / 2;                                  // synthesis hop: frames overlap by half
  const Ha = Hs * rate;                              // analysis hop through the input
  const tol = Math.max(8, Math.round((sampleRate * SEEK_MS) / 1000));
  const outLen = Math.max(1, Math.round(input.length / rate));
  const out = new Float32Array(outLen + N);
  const norm = new Float32Array(outLen + N);
  const win = hann(N);
  const L = Hs; // samples compared when lining frames up (the overlap)

  // Padded copy so frames near the ends can read past the edges.
  const pad = tol + N;
  const x = new Float32Array(input.length + 2 * pad);
  x.set(input, pad);

  let prev = pad; // where the previous frame was read from (in x)
  for (let k = 0, outPos = 0; outPos < outLen; k++, outPos += Hs) {
    const target = pad + Math.round(k * Ha);
    let best = target;
    if (k > 0) {
      // The natural continuation of the previous frame starts at prev + Hs;
      // find the candidate near `target` whose start looks most like it.
      const ref = prev + Hs;
      const lo = Math.max(0, target - tol);
      const hi = Math.min(x.length - N, target + tol);
      let bestScore = -Infinity;
      for (let c = lo; c <= hi; c += 2) {
        const sc = similarity(x, ref, c, L, COARSE);
        if (sc > bestScore) { bestScore = sc; best = c; }
      }
      // Refine around the coarse winner, sample by sample.
      const c0 = best;
      for (let c = Math.max(lo, c0 - 3); c <= Math.min(hi, c0 + 3); c++) {
        const sc = similarity(x, ref, c, L, 1);
        if (sc > bestScore) { bestScore = sc; best = c; }
      }
    }
    for (let i = 0; i < N; i++) {
      const w = win[i];
      out[outPos + i] += x[best + i] * w;
      norm[outPos + i] += w;
    }
    prev = best;
  }
  const res = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) res[i] = norm[i] > 1e-3 ? out[i] / norm[i] : out[i];
  return res;
}

// Normalised cross-correlation of x[a..a+L) and x[b..b+L), every `step` samples.
function similarity(x, a, b, L, step) {
  let xy = 0, yy = 0;
  for (let i = 0; i < L; i += step) {
    const p = x[a + i], q = x[b + i];
    xy += p * q;
    yy += q * q;
  }
  return xy / Math.sqrt(yy + 1e-9);
}

function hann(N) {
  const w = new Float32Array(N);
  for (let i = 0; i < N; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  return w;
}

// AudioBuffer in, AudioBuffer out (same buffer back at 1x). Results are
// cached per buffer and speed, so a chunk is stretched once per speed.
const cache = new WeakMap();
export function stretchBuffer(ctx, buffer, rate) {
  if (!buffer || !(rate > 0) || Math.abs(rate - 1) < 1e-3) return buffer;
  let byRate = cache.get(buffer);
  if (!byRate) { byRate = new Map(); cache.set(buffer, byRate); }
  const key = rate.toFixed(3);
  let out = byRate.get(key);
  if (out) return out;
  const chans = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    chans.push(stretchSamples(buffer.getChannelData(c), buffer.sampleRate, rate));
  }
  out = ctx.createBuffer(buffer.numberOfChannels, chans[0].length, buffer.sampleRate);
  chans.forEach((d, c) => out.copyToChannel(d, c));
  byRate.set(key, out);
  return out;
}
