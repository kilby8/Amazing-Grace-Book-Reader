// Scan pages: finding the page in a photo and squaring it up before OCR.
// Pure functions on grey-level arrays (no DOM), so they run in tests too.
//
//   findPage(gray, w, h)        -> 4 corners of the sheet of paper, or null
//   homography(from, to)        -> 3x3 matrix mapping one quad onto another
//   warpGray / warp RGBA        -> the page cut out and made rectangular
//   textAngle(gray, w, h)       -> how far the lines of print are tilted
//   linePitch(gray, w, h)       -> distance between lines of print, in px
//   bendField / unbendRGBA      -> lines that bend (an open book's page
//                                  curling into the spine) made straight
//
// A phone photo of a page is rarely square on: the page is turned, off to
// one side, small in the frame, or shot at an angle so it narrows away from
// the camera. Tesseract reads straight, evenly sized lines best, so the
// page is found, cut out along its own edges and straightened, and the
// print is scaled to the size Tesseract likes, before anything is read.

// ---------- small helpers ----------
export function blur(src, w, h, r) {
  if (r < 1) return Float32Array.from(src);
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    let s = 0;
    const row = y * w;
    for (let x = -r; x <= r; x++) s += src[row + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = s / (2 * r + 1);
      s += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0;
    for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = s / (2 * r + 1);
      s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
    }
  }
  return out;
}

// Grey copy at most `side` px on the long edge (area average).
export function shrink(gray, w, h, side) {
  const f = Math.max(1, Math.max(w, h) / side);
  const sw = Math.max(1, Math.round(w / f));
  const sh = Math.max(1, Math.round(h / f));
  const out = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    const y0 = Math.floor(y * f), y1 = Math.max(y0 + 1, Math.min(h, Math.floor((y + 1) * f)));
    for (let x = 0; x < sw; x++) {
      const x0 = Math.floor(x * f), x1 = Math.max(x0 + 1, Math.min(w, Math.floor((x + 1) * f)));
      let s = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) s += gray[yy * w + xx];
      out[y * sw + x] = s / ((y1 - y0) * (x1 - x0));
    }
  }
  return { gray: out, w: sw, h: sh, f };
}

function otsu(values) {
  const hist = new Float64Array(256);
  for (const v of values) hist[Math.max(0, Math.min(255, Math.round(v)))]++;
  let total = 0, sum = 0;
  for (let i = 0; i < 256; i++) { total += hist[i]; sum += i * hist[i]; }
  let wB = 0, sB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sB += i * hist[i];
    const between = wB * wF * (sB / wB - (sum - sB) / wF) ** 2;
    if (between > best) { best = between; t = i + 0.5; }
  }
  return t;
}

function cross(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }

function hull(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const lower = [], upper = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

function polygonSign(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i++) { const p = poly[i], q = poly[(i + 1) % poly.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return a;
}

function inside2(dest, x, y) {
  for (let i = 0; i < 4; i++) {
    const a = dest[i], b = dest[(i + 1) % 4];
    if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) > 1) return false;
  }
  return true;
}

export function polygonArea(poly) {
  let a = 0;
  for (let i = 0; i < poly.length; i++) { const p = poly[i], q = poly[(i + 1) % poly.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return Math.abs(a) / 2;
}

// Cut a convex polygon down to four corners: keep dropping the corner whose
// removal loses the least area. The straight sides of the sheet survive;
// the many little steps along them go.
function toQuad(poly) {
  const p = poly.slice();
  while (p.length > 4) {
    let k = 0, least = Infinity;
    for (let i = 0; i < p.length; i++) {
      const a = p[(i + p.length - 1) % p.length], b = p[i], c = p[(i + 1) % p.length];
      const loss = Math.abs(cross(a, b, c));
      if (loss < least) { least = loss; k = i; }
    }
    p.splice(k, 1);
  }
  return p;
}

// Corners in reading order: top-left, top-right, bottom-right, bottom-left.
export function orderCorners(q) {
  const cx = q.reduce((s, p) => s + p[0], 0) / 4;
  const cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const byAngle = q.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  // Start from the corner closest to the top-left of its own quad's frame,
  // judged along the sheet's own axes so a turned page keeps its top.
  let start = 0, best = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = byAngle[i][0] + byAngle[i][1];
    if (s < best) { best = s; start = i; }
  }
  // If the sheet is turned more than 45 degrees, the corner with the
  // smallest x+y is no longer its top-left; the caller turns it upright
  // later anyway (Tesseract's own rotation check), so this is enough.
  return [0, 1, 2, 3].map((i) => byAngle[(start + i) % 4]);
}

function angleAt(a, b, c) {
  const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
  const d = Math.hypot(...v1) * Math.hypot(...v2) || 1;
  return (Math.acos(Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / d))) * 180) / Math.PI;
}

// ---------- finding the page ----------
// Paper is the bright, even region; the table, bedspread or desk around it
// is darker or busier. On a small blurred copy (print blurs away into the
// paper), threshold at Otsu's split, keep the bright blob that holds the
// middle of the photo (or the biggest one), and fit four corners to it.
// Returns null when there's no clear sheet: the page fills the whole
// photo, or the background is as bright as the paper. The caller then
// reads the photo as it is.
export function findPage(gray, w, h) {
  return findPaper(gray, w, h).quad;
}

// As findPage, but when the sheet runs off the edge of the photo (a
// close-up) and can't be squared up, `mask` still marks where the paper is
// (1 = paper, on a small grid of `mask.w` x `mask.h` cells, each `mask.f`
// photo pixels across), so the table showing round it can be painted out.
export function findPaper(gray, w, h) {
  const none = { quad: null, mask: null };
  const S = shrink(gray, w, h, 360);
  const sw = S.w, sh = S.h;
  // Fill in the print: max filter (paper is bright), then blur.
  const filled = new Float32Array(sw * sh);
  const r = 2;
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      let m = 0;
      for (let yy = Math.max(0, y - r); yy <= Math.min(sh - 1, y + r); yy++) {
        for (let xx = Math.max(0, x - r); xx <= Math.min(sw - 1, x + r); xx++) {
          const v = S.gray[yy * sw + xx];
          if (v > m) m = v;
        }
      }
      filled[y * sw + x] = m;
    }
  }
  const g = blur(filled, sw, sh, 2);
  // Busy backgrounds (wood grain, a pattern) vary a lot from pixel to
  // pixel; paper doesn't. Local variation lowers a pixel's "paperness".
  const sq = new Float32Array(sw * sh);
  for (let i = 0; i < sq.length; i++) sq[i] = S.gray[i] * S.gray[i];
  const m1 = blur(S.gray, sw, sh, 2), m2 = blur(sq, sw, sh, 2);
  const score = new Float32Array(sw * sh);
  for (let i = 0; i < score.length; i++) {
    const sd = Math.sqrt(Math.max(0, m2[i] - m1[i] * m1[i]));
    score[i] = g[i] - 0.5 * Math.max(0, sd - 6);
  }
  const t = otsu(score);
  let fgSum = 0, bgSum = 0, nF = 0, nB = 0;
  for (let i = 0; i < score.length; i++) {
    if (score[i] > t) { fgSum += g[i]; nF++; } else { bgSum += g[i]; nB++; }
  }
  if (!nF || !nB) return none;
  // Paper has to stand out from what's around it.
  if (fgSum / nF - bgSum / nB < 25) return none;
  let bgScore = 0;
  for (let i = 0; i < score.length; i++) if (score[i] <= t) bgScore += score[i];
  bgScore /= nB;
  // A page in uneven light (a dim far edge) can drop below Otsu's split in
  // part. Try a looser split too, grown out from the clearly bright part,
  // and keep it if it still looks like one sheet.
  const loose = findSheet(score, sw, sh, t, (t + bgScore) / 2, S.f, w, h, {});
  if (loose) return { quad: loose, mask: null };
  const out = {};
  const strict = findSheet(score, sw, sh, t, t, S.f, w, h, out);
  return { quad: strict, mask: strict ? null : out.mask || null };
}

function findSheet(score, sw, sh, high, low, f, W, H, out) {
  // Hysteresis: pixels above `high`, plus pixels above `low` joined to them.
  const bright = new Uint8Array(sw * sh);
  const stack = [];
  for (let i = 0; i < score.length; i++) if (score[i] > high) { bright[i] = 1; stack.push(i); }
  while (stack.length) {
    const j = stack.pop();
    const x = j % sw, y = (j - x) / sw;
    const nb = [x > 0 ? j - 1 : -1, x < sw - 1 ? j + 1 : -1, y > 0 ? j - sw : -1, y < sh - 1 ? j + sw : -1];
    for (const k of nb) if (k >= 0 && !bright[k] && score[k] > low) { bright[k] = 1; stack.push(k); }
  }
  // Open (erode then dilate) to cut thin bright bridges to other things.
  const opened = morph(morph(bright, sw, sh, 2, false), sw, sh, 2, true);
  // Connected blobs; pick the one holding the centre, else the biggest.
  const label = new Int32Array(sw * sh).fill(-1);
  const blobs = [];
  for (let i = 0; i < opened.length; i++) {
    if (!opened[i] || label[i] >= 0) continue;
    const id = blobs.length;
    const st = [i];
    label[i] = id;
    const pts = [];
    let touches = 0;
    while (st.length) {
      const j = st.pop();
      const x = j % sw, y = (j - x) / sw;
      pts.push(j);
      if (x === 0 || y === 0 || x === sw - 1 || y === sh - 1) touches++;
      const nb = [x > 0 ? j - 1 : -1, x < sw - 1 ? j + 1 : -1, y > 0 ? j - sw : -1, y < sh - 1 ? j + sw : -1];
      for (const k of nb) if (k >= 0 && opened[k] && label[k] < 0) { label[k] = id; st.push(k); }
    }
    blobs.push({ pts, touches });
  }
  if (!blobs.length) return null;
  const centre = label[Math.floor(sh / 2) * sw + Math.floor(sw / 2)];
  let blob = blobs.reduce((a, b) => (b.pts.length > a.pts.length ? b : a));
  if (centre >= 0 && blobs[centre].pts.length > blob.pts.length * 0.5) blob = blobs[centre];
  const share = blob.pts.length / (sw * sh);
  if (share < 0.08 || share > 0.92) return null;
  // A sheet running off the photo's sides isn't one we can square up;
  // read the photo as it is.
  if (blob.touches > 2 * (sw + sh) * 0.2) {
    if (share > 0.3) {
      // Hand back where the paper is, grown a little so print at its
      // edge is safe.
      const m = new Uint8Array(sw * sh);
      for (const j of blob.pts) m[j] = 1;
      const grown = morph(m, sw, sh, 3, true);
      // Holes inside the paper (pictures, dark headings) stay paper.
      out.mask = { data: fillHoles(grown, sw, sh), w: sw, h: sh, f };
    }
    return null;
  }
  // Outline points, convex hull, four rough corners...
  const id = label[blob.pts[0]];
  const edge = [];
  for (const j of blob.pts) {
    const x = j % sw, y = (j - x) / sw;
    if (x === 0 || y === 0 || x === sw - 1 || y === sh - 1 || label[j - 1] !== id || label[j + 1] !== id || label[j - sw] !== id || label[j + sw] !== id) {
      edge.push([x + 0.5, y + 0.5]);
    }
  }
  const hl = hull(edge);
  if (hl.length < 4) return null;
  let quad = orderCorners(toQuad(hl));
  // ...then each side refitted as a straight line through the outline
  // points along it, and the corners put where the lines cross. Cutting
  // the hull down to four points tends to clip a corner; this doesn't.
  quad = refine(quad, edge) || quad;
  // Must look like a sheet: fills most of its own outline, no wild corners.
  const qa = polygonArea(quad);
  if (qa < blob.pts.length * 0.85 || qa > blob.pts.length * 1.25) return null;
  for (let i = 0; i < 4; i++) {
    const a = angleAt(quad[(i + 3) % 4], quad[i], quad[(i + 1) % 4]);
    if (a < 45 || a > 135) return null;
  }
  // Opening took a pixel or so off the sheet; give it back, plus a small
  // margin so print near the edge is never cut (the margin's table is
  // painted white later), and scale back to the photo's size.
  const cx = quad.reduce((s, p) => s + p[0], 0) / 4, cy = quad.reduce((s, p) => s + p[1], 0) / 4;
  return quad.map(([x, y]) => {
    const gx = cx + (x - cx) * 1.02, gy = cy + (y - cy) * 1.02;
    return [Math.min(W, Math.max(0, gx * f)), Math.min(H, Math.max(0, gy * f))];
  });
}

function refine(quad, edge) {
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const a = quad[i], b = quad[(i + 1) % 4];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const nx = (a[1] - b[1]) / len, ny = (b[0] - a[0]) / len;
    const pts = [];
    for (const p of edge) {
      const tpar = ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / (len * len);
      if (tpar < 0.1 || tpar > 0.9) continue; // stay clear of the corners
      if (Math.abs((p[0] - a[0]) * nx + (p[1] - a[1]) * ny) < 4) pts.push(p);
    }
    if (pts.length < 8) return null;
    // Total least squares line through the points.
    let mx = 0, my = 0;
    for (const p of pts) { mx += p[0]; my += p[1]; }
    mx /= pts.length; my /= pts.length;
    let sxx = 0, syy = 0, sxy = 0;
    for (const p of pts) { const dx = p[0] - mx, dy = p[1] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
    const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    lines.push({ px: mx, py: my, dx: Math.cos(th), dy: Math.sin(th) });
  }
  const out = [];
  for (let i = 0; i < 4; i++) {
    const L1 = lines[(i + 3) % 4], L2 = lines[i];
    const den = L1.dx * L2.dy - L1.dy * L2.dx;
    if (Math.abs(den) < 1e-6) return null;
    const tt = ((L2.px - L1.px) * L2.dy - (L2.py - L1.py) * L2.dx) / den;
    const p = [L1.px + L1.dx * tt, L1.py + L1.dy * tt];
    if (Math.hypot(p[0] - quad[i][0], p[1] - quad[i][1]) > 25) return null;
    out.push(p);
  }
  return out;
}

function fillHoles(m, w, h) {
  const outside = new Uint8Array(w * h);
  const st = [];
  for (let x = 0; x < w; x++) st.push(x, (h - 1) * w + x);
  for (let y = 0; y < h; y++) st.push(y * w, y * w + w - 1);
  while (st.length) {
    const j = st.pop();
    if (outside[j] || m[j]) continue;
    outside[j] = 1;
    const x = j % w, y = (j - x) / w;
    if (x > 0) st.push(j - 1);
    if (x < w - 1) st.push(j + 1);
    if (y > 0) st.push(j - w);
    if (y < h - 1) st.push(j + w);
  }
  const res = new Uint8Array(w * h);
  for (let i = 0; i < res.length; i++) res[i] = outside[i] ? 0 : 1;
  return res;
}

function morph(src, w, h, r, grow) {
  // Square structuring element, separable.
  const tmp = new Uint8Array(src.length), out = new Uint8Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = grow ? 0 : 1;
      for (let xx = Math.max(0, x - r); xx <= Math.min(w - 1, x + r); xx++) {
        const s = src[y * w + xx];
        if (grow ? s : !s) { v = grow ? 1 : 0; break; }
      }
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = grow ? 0 : 1;
      for (let yy = Math.max(0, y - r); yy <= Math.min(h - 1, y + r); yy++) {
        const s = tmp[yy * w + x];
        if (grow ? s : !s) { v = grow ? 1 : 0; break; }
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

// Width and height the flattened page should have: the average length of
// opposite sides (good enough for the tilt of a hand-held phone).
export function quadSize(q) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  return { w: (d(q[0], q[1]) + d(q[3], q[2])) / 2, h: (d(q[0], q[3]) + d(q[1], q[2])) / 2 };
}

// ---------- perspective ----------
// 3x3 homography H with H * from[i] ~ to[i] (four point pairs).
export function homography(from, to) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i], [u, v] = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  const h = solve(A, b);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / d;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / (row[i] || 1e-12));
}

export function applyH(H, x, y) {
  const z = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / z, (H[3] * x + H[4] * y + H[5]) / z];
}

// Cut the quad out of an RGBA image into an outW x outH RGBA image.
// Bilinear sampling; outside the photo turns white.
export function warpRGBA(src, sw, sh, quad, outW, outH) {
  return warpTo(src, sw, sh, quad, [[0, 0], [outW, 0], [outW, outH], [0, outH]], outW, outH);
}

// The same, but the page lands on `dest` (four points in the output, e.g.
// the page turned and scaled) in an outW x outH image; everything outside
// `dest` is white. One resampling from the photo, so no extra blur.
export function warpTo(src, sw, sh, quad, dest, outW, outH) {
  const H = homography(dest, quad);
  const inside = (x, y) => {
    for (let i = 0; i < 4; i++) {
      const a = dest[i], b = dest[(i + 1) % 4];
      if ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) < -1) return false;
    }
    return true;
  };
  const clockwise = polygonSign(dest) > 0;
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    // Walk the row with the projective terms updated incrementally.
    const yy = y + 0.5;
    let nx = H[0] * 0.5 + H[1] * yy + H[2];
    let ny = H[3] * 0.5 + H[4] * yy + H[5];
    let nz = H[6] * 0.5 + H[7] * yy + H[8];
    for (let x = 0; x < outW; x++) {
      const fx = nx / nz - 0.5, fy = ny / nz - 0.5;
      nx += H[0]; ny += H[3]; nz += H[6];
      const o = (y * outW + x) * 4;
      if (fx < -1 || fy < -1 || fx > sw || fy > sh || (clockwise ? !inside(x + 0.5, yy) : !inside2(dest, x + 0.5, yy))) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 255; continue; }
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(fx))), y0 = Math.max(0, Math.min(sh - 1, Math.floor(fy)));
      const x1 = Math.min(sw - 1, x0 + 1), y1 = Math.min(sh - 1, y0 + 1);
      const tx = Math.max(0, Math.min(1, fx - x0)), ty = Math.max(0, Math.min(1, fy - y0));
      const a = (y0 * sw + x0) * 4, b = (y0 * sw + x1) * 4, c = (y1 * sw + x0) * 4, d = (y1 * sw + x1) * 4;
      for (let k = 0; k < 3; k++) {
        const top = src[a + k] + (src[b + k] - src[a + k]) * tx;
        const bot = src[c + k] + (src[d + k] - src[c + k]) * tx;
        out[o + k] = top + (bot - top) * ty;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

// ---------- tilt and print size ----------
// Dark (ink) pixels of a small copy, as coordinates: print is darker than
// the paper around it.
function inkPoints(gray, w, h, side) {
  const S = shrink(gray, w, h, side);
  const bg = blur(S.gray, S.w, S.h, Math.max(4, Math.round(Math.max(S.w, S.h) / 40)));
  const pts = [];
  for (let y = 0; y < S.h; y++) {
    for (let x = 0; x < S.w; x++) {
      const i = y * S.w + x;
      if (S.gray[i] < bg[i] * 0.8) pts.push(x, y);
    }
  }
  return { pts, S };
}

// Lines of print, turned by the right angle, pile their ink into narrow
// rows: the angle whose row histogram is most peaked is the tilt.
// Returns degrees, positive = print runs downhill to the right.
export function textAngle(gray, w, h, range = 20) {
  const { pts, S } = inkPoints(gray, w, h, 900);
  const n = pts.length / 2;
  if (n < 200) return 0;
  const step = Math.max(1, Math.floor(n / 40000));
  const diag = Math.ceil(Math.hypot(S.w, S.h));
  const hist = new Float32Array(diag * 2 + 2);
  const peak = (deg) => {
    const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    hist.fill(0);
    for (let i = 0; i < n; i += step) {
      const x = pts[2 * i], y = pts[2 * i + 1];
      hist[Math.round(y * c - x * s) + diag]++;
    }
    let e = 0;
    for (let i = 0; i < hist.length; i++) e += hist[i] * hist[i];
    return e;
  };
  let best = 0, bestE = -1;
  for (let d = -range; d <= range; d += 1) { const e = peak(d); if (e > bestE) { bestE = e; best = d; } }
  let fine = best;
  for (let d = best - 1; d <= best + 1; d += 0.1) { const e = peak(d); if (e > bestE) { bestE = e; fine = d; } }
  return Math.round(fine * 10) / 10;
}

// Distance from one line of print to the next, in px of the input: the
// strongest repeat of the row-by-row ink profile (rows taken along
// `angle`, the tilt textAngle found), checked against a half, third, quarter and fifth of
// it so a repeat every second line isn't taken for the line spacing.
export function linePitch(gray, w, h, angle = 0) {
  const side = Math.min(1400, Math.max(w, h));
  const { pts, S } = inkPoints(gray, w, h, side);
  if (pts.length < 400) return 0;
  const a = (angle * Math.PI) / 180, c = Math.cos(a), sn = Math.sin(a);
  const off = Math.ceil(S.w * Math.abs(sn));
  const len = Math.ceil(S.h * Math.abs(c) + S.w * Math.abs(sn)) + 2;
  const prof = new Float32Array(len);
  for (let i = 0; i < pts.length; i += 2) {
    const k = Math.round(pts[i + 1] * c - pts[i] * sn) + off;
    if (k >= 0 && k < len) prof[k]++;
  }
  let mean = 0;
  for (const v of prof) mean += v;
  mean /= len;
  for (let i = 0; i < len; i++) prof[i] -= mean;
  const maxLag = Math.min(Math.floor(len / 3), 300);
  if (maxLag < 8) return 0;
  const ac = new Float32Array(maxLag + 2);
  for (let lag = 0; lag <= maxLag + 1; lag++) {
    let s = 0;
    for (let i = 0; i + lag < len; i++) s += prof[i] * prof[i + lag];
    ac[lag] = s;
  }
  const isPeak = (l) => l > 3 && l <= maxLag && ac[l] > 0 && ac[l] >= ac[l - 1] && ac[l] >= ac[l + 1];
  let best = 0;
  for (let l = 4; l <= maxLag; l++) if (isPeak(l) && (!best || ac[l] > ac[best])) best = l;
  if (!best || ac[best] < ac[0] * 0.08) return 0;
  // Prefer the fundamental: a strong peak near best/2 or best/3.
  for (const div of [5, 4, 3, 2]) {
    const target = best / div;
    let cand = 0;
    for (let l = Math.max(4, Math.floor(target - 2)); l <= Math.ceil(target + 2); l++) if (isPeak(l) && (!cand || ac[l] > ac[cand])) cand = l;
    if (cand && ac[cand] > ac[best] * 0.5) { best = cand; break; }
  }
  // Sub-pixel: parabola through the peak.
  const y0 = ac[best - 1], y1 = ac[best], y2 = ac[best + 1];
  const den = y0 - 2 * y1 + y2;
  const shift = den ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0;
  return (best + shift) * S.f;
}

// ---------- bent lines (a page curling into the spine) ----------
// A book held open doesn't lie flat: the page curls down into the spine
// and often bulges a little in the middle, so after the page is cut out
// and levelled its lines of print still bend, rising or dipping towards
// one side. Tesseract reads a line by following it straight across; when
// a line drifts by more than about a third of the gap to the next, words
// get mixed up with the line above or below.
//
// bendField measures the bend: the page is cut into narrow upright
// strips, and in each stretch of each strip the row-by-row ink profile is
// matched against the strip beside it, which says how far the lines move
// up or down from one strip to the next. A smooth surface (a cubic spline
// across the page times a parabola down it) is fitted to all those steps
// at once, so a short last line of a paragraph or a blank margin doesn't
// break the chain. unbendRGBA then moves each column up or down so every
// line runs straight. Returns null when the lines are already straight
// (bending by less than a sixth of the line gap), so flat pages are
// never touched.

// Grey crop of a rectangle (whole pixels).
function crop(gray, w, x0, y0, cw, ch) {
  const out = new Float32Array(cw * ch);
  for (let y = 0; y < ch; y++) out.set(gray.subarray((y0 + y) * w + x0, (y0 + y) * w + x0 + cw), y * cw);
  return out;
}

// Line gap near the middle of the page, where a bent line is still
// nearly straight over a narrow width.
function middlePitch(gray, w, h) {
  const cw = Math.max(40, Math.round(w / 4));
  let best = 0;
  for (const fx of [0.5, 0.3, 0.7]) {
    const x0 = Math.max(0, Math.min(w - cw, Math.round(w * fx - cw / 2)));
    const p = linePitch(crop(gray, w, x0, 0, cw, h), cw, h, 0);
    if (p > 4) { best = p; break; }
  }
  return best;
}

// Uniform cubic B-spline basis value for knot spacing 1, centred on 0.
function bspline(t) {
  const a = Math.abs(t);
  if (a >= 2) return 0;
  if (a >= 1) return ((2 - a) ** 3) / 6;
  return (4 - 6 * a * a + 3 * a ** 3) / 6;
}

export function bendField(gray, w, h, pitch = 0, minBend = 0.15) {
  const p0 = pitch > 4 ? pitch : middlePitch(gray, w, h);
  if (!(p0 > 4)) return null;
  // Work small: about 14 px from one line to the next.
  const f = Math.max(1, p0 / 14);
  const S = shrink(gray, w, h, Math.max(w, h) / f);
  const sw = S.w, sh = S.h, P = p0 / S.f;
  if (sw < 6 * P || sh < 6 * P) return null;
  // Ink: how much darker than the paper around it.
  const bg = blur(S.gray, sw, sh, Math.max(3, Math.round(P * 1.5)));
  const ink = new Float32Array(sw * sh);
  for (let i = 0; i < ink.length; i++) ink[i] = Math.max(0, bg[i] * 0.92 - S.gray[i]);
  // Narrow strips (a word or so wide, overlapping), so a curl that
  // happens all within the last inch before the spine is still seen.
  const SW = Math.max(6, Math.round(P * 1.2)), step = Math.max(2, Math.round(SW * 0.4));
  const strips = [];
  const starts = [];
  for (let x0 = 0; x0 + SW <= sw; x0 += step) starts.push(x0);
  // The last strip runs to the edge, so a curl right at the spine counts.
  if (starts.length && starts[starts.length - 1] + SW < sw) starts.push(sw - SW);
  // How bright the paper is: a strip over the table, or the dark edge of
  // the photo, is no place to look for lines.
  const sorted = Float32Array.from(bg).sort();
  const paperLevel = sorted[Math.floor(sorted.length * 0.9)];
  for (const x0 of starts) {
    const prof = new Float32Array(sh);
    const pale = new Uint8Array(sh);
    for (let y = 0; y < sh; y++) {
      let s = 0, b = Infinity;
      const row = y * sw + x0;
      for (let x = 0; x < SW; x++) { s += ink[row + x]; if (bg[row + x] < b) b = bg[row + x]; }
      prof[y] = s;
      pale[y] = b > paperLevel * 0.6 ? 1 : 0;
    }
    // A little smoothing so letters' ascenders don't decide the match.
    const sm = new Float32Array(sh);
    for (let y = 0; y < sh; y++) sm[y] = (prof[Math.max(0, y - 1)] + 2 * prof[y] + prof[Math.min(sh - 1, y + 1)]) / 4;
    strips.push({ xc: x0 + SW / 2, prof: sm, pale });
  }
  if (strips.length < 5) return null;
  let inkMean = 0;
  for (const s of strips) for (const v of s.prof) inkMean += v;
  inkMean /= strips.length * sh;
  // Steps between neighbouring strips, window by window down the page.
  const half = Math.round(P * 2.5), maxLag = Math.floor(P * 0.5), ystep = Math.max(2, Math.round(P * 1.2));
  const obs = []; // { x0, x1, y, d, wgt }
  const Pi = Math.round(P);
  // Lines of print repeat every line gap; wood grain, cloth and noise
  // don't (or not at that spacing).
  const linesLike = (A, yc, ma, sa) => {
    let r = 0;
    for (let y = yc - half; y + Pi <= yc + half; y++) r += (A[y] - ma) * (A[y + Pi] - ma);
    return r / sa > 0.25;
  };
  for (let k = 0; k + 1 < strips.length; k++) {
    const A = strips[k].prof, B = strips[k + 1].prof;
    const pa = strips[k].pale, pb = strips[k + 1].pale;
    for (let yc = half + maxLag; yc < sh - half - maxLag; yc += ystep) {
      let ma = 0, sa = 0, ok = true;
      for (let y = yc - half; y <= yc + half; y++) { ma += A[y]; if (!pa[y] || !pb[y]) ok = false; }
      if (!ok) continue;
      ma /= 2 * half + 1;
      if (ma < inkMean * 0.35) continue;
      for (let y = yc - half; y <= yc + half; y++) sa += (A[y] - ma) ** 2;
      if (sa <= 0 || !linesLike(A, yc, ma, sa)) continue;
      const cc = new Float64Array(2 * maxLag + 1);
      let bestL = 0, bestC = -Infinity;
      for (let L = -maxLag; L <= maxLag; L++) {
        let mb = 0;
        for (let y = yc - half; y <= yc + half; y++) mb += B[y + L];
        mb /= 2 * half + 1;
        let sab = 0, sb = 0;
        for (let y = yc - half; y <= yc + half; y++) { const db = B[y + L] - mb; sab += (A[y] - ma) * db; sb += db * db; }
        const c = sb > 0 ? sab / Math.sqrt(sa * sb) : -1;
        cc[L + maxLag] = c;
        if (c > bestC) { bestC = c; bestL = L; }
      }
      if (bestC < 0.6) continue;
      // An edge of the search range isn't a real peak.
      if (Math.abs(bestL) === maxLag) continue;
      const y0 = cc[bestL + maxLag - 1], y1 = cc[bestL + maxLag], y2 = cc[bestL + maxLag + 1];
      const den = y0 - 2 * y1 + y2;
      const d = bestL + (den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / den)) : 0);
      obs.push({ x0: strips[k].xc, x1: strips[k + 1].xc, y: yc + d / 2, d, wgt: (bestC - 0.5) * 2 });
    }
  }
  if (obs.length < 12) return null;
  // Fit D(x, y) = sum_i sum_j a_ij B_i(x) Y_j(y): M splines across, a
  // parabola down. Only differences across x are observed, so the part
  // that depends on y alone is free; a light ridge pins it at zero.
  const M = 14, J = 3, N = M * J;
  const knot = (sw - 1) / (M - 3);
  const bx = (x, i) => bspline(x / knot - (i - 1));
  const yn = (y) => (2 * y) / (sh - 1) - 1;
  const by = (y, j) => (j === 0 ? 1 : j === 1 ? yn(y) : 1.5 * yn(y) ** 2 - 0.5);
  const AtA = Array.from({ length: N }, () => new Float64Array(N));
  const Atb = new Float64Array(N);
  const row = new Float64Array(N);
  for (const o of obs) {
    for (let i = 0; i < M; i++) {
      const dxv = bx(o.x1, i) - bx(o.x0, i);
      for (let j = 0; j < J; j++) row[i * J + j] = dxv * by(o.y, j);
    }
    for (let a = 0; a < N; a++) {
      if (!row[a]) continue;
      Atb[a] += o.wgt * row[a] * o.d;
      for (let b = 0; b < N; b++) AtA[a][b] += o.wgt * row[a] * row[b];
    }
  }
  // Smoothness across x (second differences of neighbouring splines) and
  // a tiny ridge.
  let wsum = 0;
  for (const o of obs) wsum += o.wgt;
  const lam = wsum * 0.0005, ridge = wsum * 1e-5;
  for (let j = 0; j < J; j++) {
    for (let i = 1; i + 1 < M; i++) {
      const idx = [(i - 1) * J + j, i * J + j, (i + 1) * J + j], cf = [1, -2, 1];
      for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) AtA[idx[a]][idx[b]] += lam * cf[a] * cf[b];
    }
  }
  for (let a = 0; a < N; a++) AtA[a][a] += ridge;
  const coef = solve(AtA.map((r) => Array.from(r)), Array.from(Atb));
  const raw = (x, y) => {
    let s = 0;
    for (let i = 0; i < M; i++) {
      const v = bx(x, i);
      if (!v) continue;
      for (let j = 0; j < J; j++) s += coef[i * J + j] * v * by(y, j);
    }
    return s;
  };
  // Where the print is (so the bend is judged, and pinned, there only).
  let xa = Infinity, xb = -Infinity, ya = Infinity, yb = -Infinity;
  for (const o of obs) { xa = Math.min(xa, o.x0); xb = Math.max(xb, o.x1); ya = Math.min(ya, o.y); yb = Math.max(yb, o.y); }
  // Remove the part that only depends on y (the mean across the print),
  // on a small grid, and see how far the lines bend.
  const GX = 48, GY = 32;
  const grid = new Float32Array(GX * GY);
  let worst = 0;
  for (let gy = 0; gy < GY; gy++) {
    const y = (gy / (GY - 1)) * (sh - 1);
    let mean = 0, n = 0;
    for (let gx = 0; gx < GX; gx++) {
      const x = (gx / (GX - 1)) * (sw - 1);
      const v = raw(Math.max(xa, Math.min(xb, x)), y);
      grid[gy * GX + gx] = v;
      if (x >= xa && x <= xb) { mean += v; n++; }
    }
    mean = n ? mean / n : 0;
    for (let gx = 0; gx < GX; gx++) {
      const x = (gx / (GX - 1)) * (sw - 1);
      grid[gy * GX + gx] = Math.max(-3 * P, Math.min(3 * P, grid[gy * GX + gx] - mean));
      if (y >= ya && y <= yb && x >= xa && x <= xb) worst = Math.max(worst, Math.abs(grid[gy * GX + gx]));
    }
  }
  const bend = worst / P; // in line gaps
  if (bend < minBend) return null;
  // Back in the input's pixels: how far down the line through (x, y) sits.
  const fx = (sw - 1) / (w - 1 || 1), fy = (sh - 1) / (h - 1 || 1);
  const at = (x, y) => {
    const gx = Math.max(0, Math.min(GX - 1.001, (x * fx * (GX - 1)) / (sw - 1)));
    const gy = Math.max(0, Math.min(GY - 1.001, (y * fy * (GY - 1)) / (sh - 1)));
    const ix = Math.floor(gx), iy = Math.floor(gy), tx = gx - ix, ty = gy - iy;
    const g = (a, b) => grid[b * GX + a];
    const v = (g(ix, iy) * (1 - tx) + g(ix + 1, iy) * tx) * (1 - ty) + (g(ix, iy + 1) * (1 - tx) + g(ix + 1, iy + 1) * tx) * ty;
    return v * S.f;
  };
  // How much bigger the print is in each column than on average: the
  // lines' spread down the page there (1 + dD/dy over the print). Print
  // nearer the camera is bigger both ways, and where the page slopes
  // down into the spine it is squeezed across as well; stretching each
  // column across by the same amount evens the letters out.
  const mag = new Float64Array(GX);
  {
    const ys = [];
    for (let gy = 0; gy < GY; gy++) { const y = (gy / (GY - 1)) * (sh - 1); if (y >= ya && y <= yb) ys.push(gy); }
    for (let gx = 0; gx < GX; gx++) {
      if (ys.length < 3) { mag[gx] = 1; continue; }
      let my = 0, mv = 0;
      for (const gy of ys) { my += gy; mv += grid[gy * GX + gx]; }
      my /= ys.length; mv /= ys.length;
      let sxy = 0, sxx = 0;
      for (const gy of ys) { const dy = gy - my; sxy += dy * (grid[gy * GX + gx] - mv); sxx += dy * dy; }
      const slope = sxx ? sxy / sxx / ((sh - 1) / (GY - 1)) : 0;
      mag[gx] = Math.max(0.6, Math.min(1.6, 1 + slope));
    }
  }
  let mlo = Infinity, mhi = -Infinity;
  for (let gx = 0; gx < GX; gx++) {
    const x = (gx / (GX - 1)) * (sw - 1);
    if (x >= xa && x <= xb) { mlo = Math.min(mlo, mag[gx]); mhi = Math.max(mhi, mag[gx]); }
  }
  // Output column X -> input column x: dx/dX = mag(x) / mean(mag), so the
  // page keeps its width.
  let xmap = null, outW = w;
  if (mhi - mlo > 0.05) {
    const magAt = (x) => {
      const g = Math.max(0, Math.min(GX - 1.001, (x / (w - 1 || 1)) * (GX - 1)));
      const i = Math.floor(g), t = g - i;
      return mag[i] * (1 - t) + mag[i + 1] * t;
    };
    // Cumulative output position of each input column.
    const pos = new Float64Array(w + 1);
    for (let x = 0; x < w; x++) pos[x + 1] = pos[x] + 1 / magAt(x + 0.5);
    const k = w / pos[w];
    xmap = new Float32Array(w);
    let x = 0;
    for (let X = 0; X < w; X++) {
      const target = (X + 0.5) / k;
      while (x < w - 1 && pos[x + 1] < target) x++;
      const span = pos[x + 1] - pos[x] || 1;
      xmap[X] = x + (target - pos[x]) / span - 0.5;
    }
  }
  return { at, bend, pitch: p0, observations: obs.length, across: xmap ? mhi / mlo : 1, xmap };
}

// Move every column so the lines run straight: the output pixel at
// (x, Y) comes from (x, Y + D(x, Y)). Bilinear sampling; off the page is
// white.
export function unbendRGBA(src, w, h, field) {
  const out = new Uint8ClampedArray(w * h * 4);
  // D changes slowly: sample it every 8 px and interpolate down columns.
  const STEP = 8;
  const rows = Math.ceil(h / STEP) + 1;
  const col = new Float32Array(rows);
  for (let X = 0; X < w; X++) {
    // Column X of the output comes from column sx of the input (the
    // stretch across, if any), mixed from its two neighbours.
    const sx = field.xmap ? Math.max(0, Math.min(w - 1, field.xmap[X])) : X;
    const xa = Math.floor(sx), xb = Math.min(w - 1, xa + 1), tx = sx - xa;
    for (let r = 0; r < rows; r++) col[r] = field.at(sx, Math.min(h - 1, r * STEP));
    for (let y = 0; y < h; y++) {
      const r = y / STEP, r0 = Math.min(rows - 2, Math.floor(r)), t = r - r0;
      const sy = y + col[r0] * (1 - t) + col[r0 + 1] * t;
      const o = (y * w + X) * 4;
      if (sy < 0 || sy > h - 1) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 255; continue; }
      const y0 = Math.floor(sy), y1 = Math.min(h - 1, y0 + 1), ty = sy - y0;
      const a = (y0 * w + xa) * 4, b = (y1 * w + xa) * 4, c = (y0 * w + xb) * 4, d = (y1 * w + xb) * 4;
      for (let k = 0; k < 3; k++) {
        const left = src[a + k] + (src[b + k] - src[a + k]) * ty;
        const right = src[c + k] + (src[d + k] - src[c + k]) * ty;
        out[o + k] = left + (right - left) * tx;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}
