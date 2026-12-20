// Speed without pitch change: checks web/public/stretch.js.
//   node test-stretch.mjs [voice.f32 ...]   (mono float32 at 24 kHz; optional)
// With no files it uses a synthetic voice: a glottal pulse train whose pitch
// glides 100 -> 220 Hz, shaped by two formants, with pauses like speech.
// For each speed it checks the length and that the pitch (median F0 by
// autocorrelation, voiced frames only) stays within 3% of the original, and
// shows what plain playbackRate (the old way) would have done.
import { readFileSync, writeFileSync } from "node:fs";
import { stretchSamples } from "./public/stretch.js";

const SR = 24000;
let pass = 0, fail = 0;
const check = (name, ok, extra = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${extra}`); };

function synthVoice(seconds = 6) {
  const n = SR * seconds, x = new Float32Array(n);
  let phase = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
  const res = (f, bw) => { const r = Math.exp(-Math.PI * bw / SR); return [2 * r * Math.cos(2 * Math.PI * f / SR), -r * r]; };
  const [a1, a2] = res(700, 90), [b1, b2] = res(1200, 110);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f0 = 100 + 120 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 0.3 * t));
    phase += f0 / SR;
    let e = 0;
    if (phase >= 1) { phase -= 1; e = 1; }
    const voiced = (t % 1.5) < 1.2 ? 1 : 0; // 0.3 s pause every 1.5 s
    const y = e * voiced + a1 * y1 + a2 * y2; y2 = y1; y1 = y;
    const z = y + b1 * z1 + b2 * z2; z2 = z1; z1 = z;
    x[i] = z;
  }
  let m = 0; for (const v of x) m = Math.max(m, Math.abs(v));
  for (let i = 0; i < n; i++) x[i] *= 0.5 / m;
  return x;
}

// Median F0 over voiced 40 ms frames (normalised autocorrelation, 70-400 Hz).
export function medianF0(x) {
  const N = 960, hop = 480, f0s = [];
  let peak = 0; for (const v of x) peak = Math.max(peak, Math.abs(v));
  for (let s = 0; s + N + 400 < x.length; s += hop) {
    let e = 0; for (let i = 0; i < N; i++) e += x[s + i] * x[s + i];
    if (Math.sqrt(e / N) < peak * 0.05) continue;
    let best = 0, bestLag = 0;
    for (let lag = Math.floor(SR / 400); lag <= Math.ceil(SR / 70); lag++) {
      let xy = 0, yy = 0;
      for (let i = 0; i < N; i++) { xy += x[s + i] * x[s + i + lag]; yy += x[s + i + lag] ** 2; }
      const r = xy / Math.sqrt(e * yy + 1e-12);
      if (r > best) { best = r; bestLag = lag; }
    }
    if (best > 0.6) f0s.push(SR / bestLag);
  }
  f0s.sort((a, b) => a - b);
  return f0s.length ? f0s[f0s.length >> 1] : 0;
}

function rms(x) { let e = 0; for (const v of x) e += v * v; return Math.sqrt(e / x.length); }

const inputs = process.argv.slice(2).length
  ? process.argv.slice(2).map((f) => [f, new Float32Array(new Uint8Array(readFileSync(f)).buffer)])
  : [["synthetic voice", synthVoice()]];
const OUT = process.env.STRETCH_OUT; // write stretched .f32 files here to listen to

for (const [name, x] of inputs) {
  const f0 = medianF0(x);
  console.log(`\n${name}: ${(x.length / SR).toFixed(2)} s, median pitch ${f0.toFixed(1)} Hz`);
  for (const rate of [0.75, 1.25, 1.5, 2]) {
    const t0 = performance.now();
    const y = stretchSamples(x, SR, rate);
    const ms = performance.now() - t0;
    const f1 = medianF0(y);
    const lenRatio = x.length / y.length;
    check(`${rate}x length`, Math.abs(lenRatio - rate) / rate < 0.01, `(${(y.length / SR).toFixed(2)} s, ${lenRatio.toFixed(3)}x)`);
    check(`${rate}x pitch kept`, Math.abs(f1 - f0) / f0 < 0.03, `(${f1.toFixed(1)} Hz vs ${f0.toFixed(1)}; old way: ${(f0 * rate).toFixed(1)} Hz)`);
    check(`${rate}x loudness kept`, Math.abs(rms(y) / rms(x) - 1) < 0.15, `(rms ratio ${(rms(y) / rms(x)).toFixed(2)})`);
    check(`${rate}x fast enough`, ms < (x.length / SR) * 20, `(${ms.toFixed(0)} ms for ${(x.length / SR).toFixed(1)} s of audio)`);
    if (OUT) writeFileSync(`${OUT}/${name.replace(/\W+/g, "_")}-${rate}x.f32`, Buffer.from(y.buffer));
  }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
