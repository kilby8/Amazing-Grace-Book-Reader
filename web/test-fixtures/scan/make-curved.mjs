// Makes the "curved" Scan pages fixtures: photos of an open book whose
// page curls down into the spine or bulges up in the middle, so the lines
// of print bend instead of running straight. The text is original
// (curved.json). Each page is rendered flat in Chrome, then bent in a
// canvas: the page is a surface that rises from the spine (`curl` px high,
// reaching full height `reach` px from the spine) and/or bulges in the
// middle (`bulge` px), photographed from straight above by a camera
// 1300 px away, so the parts nearer the camera come out bigger. The side
// near the spine is shaded. Only needed to rebuild the fixtures:
//
//   CHROME=/path/to/chrome FONTS=/path/to/fonts node make-curved.mjs
//
// FONTS holds unpacked @fontsource packages, as for make-crooked.mjs.
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const HERE = dirname(fileURLToPath(import.meta.url));
const FONTS = process.env.FONTS;
const data = JSON.parse(readFileSync(join(HERE, "curved.json"), "utf8"));

const face = (family, dir, file, weight = 400, style = "normal") =>
  `@font-face{font-family:'${family}';src:url(data:font/woff2;base64,${readFileSync(join(FONTS, dir, "files", file)).toString("base64")});font-weight:${weight};font-style:${style}}`;
const FACES = [
  face("Garamond", "eb-garamond", "eb-garamond-latin-400-normal.woff2"),
  face("Fell", "im-fell-english", "im-fell-english-latin-400-normal.woff2"),
  face("Elite", "special-elite", "special-elite-latin-400-normal.woff2"),
  face("Playfair", "playfair-display", "playfair-display-latin-400-normal.woff2"),
].join("\n");

const BACKS = {
  wood: "background:repeating-linear-gradient(87deg,#6b4423 0 7px,#7a5230 7px 11px,#5c3a1e 11px 19px,#8a5f3a 19px 23px,#6e4826 23px 31px),#6b4423;",
  pale: "background:linear-gradient(120deg,#cfc7b8,#bdb4a3 60%,#c9c0ae);",
  cloth: "background:repeating-linear-gradient(45deg,#2d3f5c 0 14px,#3c5274 14px 28px),repeating-linear-gradient(-45deg,rgba(255,255,255,.08) 0 3px,transparent 3px 20px);background-blend-mode:overlay;",
  dark: "background:#2a2522;",
};
const FONT = {
  oldstyle: "font-family:Fell;font-size:25px;line-height:1.38;",
  typewriter: "font-family:Elite;font-size:20px;line-height:1.5;",
  display: "font-family:Playfair;font-size:22px;line-height:1.45;",
  sans: "font-family:Inter,'DejaVu Sans',sans-serif;font-weight:300;font-size:21px;line-height:1.5;",
  serif: "font-family:Garamond;font-size:25px;line-height:1.36;",
};
const PW = 640, PH = 900;

const browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true, args: ["--no-sandbox"] });
const tab = await browser.newPage();
for (const p of data.pages) {
  const s = p.shot;
  // 1. The flat page on its own.
  await tab.setViewport({ width: PW, height: PH, deviceScaleFactor: 1 });
  const paras = p.paras.map((t, i) => `<p style="margin:0;text-indent:${i ? "1.6em" : "0"}">${t}</p>`).join("");
  await tab.setContent(`<!doctype html><html><head><style>${FACES}
    html,body{margin:0;width:${PW}px;height:${PH}px;overflow:hidden;background:#f4efe4;color:#1d1a17}
    .paper{box-sizing:border-box;width:${PW}px;height:${PH}px;padding:56px 54px;${FONT[p.font]}}
  </style></head><body><div class="paper">
    <div style="display:flex;justify-content:space-between;font-size:15px;letter-spacing:.12em;margin-bottom:26px"><span>${data.title}</span><span>${p.n}</span></div>
    <div style="text-align:justify;hyphens:none">${paras}</div></div></body></html>`, { waitUntil: "load" });
  await tab.evaluate(async () => { for (const f of ["30px Garamond", "30px Fell", "25px Elite", "27px Playfair"]) await document.fonts.load(f); await document.fonts.ready; });
  const flat = (await tab.screenshot({ type: "png" })).toString("base64");
  // 2. The background on its own.
  await tab.setViewport({ width: s.w, height: s.h, deviceScaleFactor: 1 });
  await tab.setContent(`<!doctype html><html><body style="margin:0;width:100vw;height:100vh;${BACKS[s.back]}"></body></html>`);
  const back = (await tab.screenshot({ type: "png" })).toString("base64");
  // 3. Bend the page and lay it on the background.
  const jpeg = await tab.evaluate(async (flat, back, s, PW, PH, seed) => {
    const load = (b64) => new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.src = "data:image/png;base64," + b64; });
    const [fi, bi] = await Promise.all([load(flat), load(back)]);
    const c = document.createElement("canvas");
    c.width = s.w; c.height = s.h;
    const ctx = c.getContext("2d");
    ctx.drawImage(bi, 0, 0);
    const fc = document.createElement("canvas");
    fc.width = PW; fc.height = PH;
    fc.getContext("2d").drawImage(fi, 0, 0);
    const src = fc.getContext("2d").getImageData(0, 0, PW, PH).data;
    const out = ctx.getImageData(0, 0, s.w, s.h);
    const d = out.data;
    // Height of the page above the table at arc length u from its left edge.
    const z = (u) => {
      let h = 0;
      if (s.spine) { const dist = s.spine === "left" ? u : PW - u; h += (s.curl || 0) * (1 - Math.exp(-Math.max(0, dist) / (s.reach || 120))); }
      if (s.bulge) h += s.bulge * Math.sin((Math.PI * u) / PW);
      return h;
    };
    // Flat position x(u) and projected X(u), on a fine table.
    const F = 1300, N = PW * 4;
    const xs = new Float64Array(N + 1), zs = new Float64Array(N + 1), slope = new Float64Array(N + 1);
    let x = 0;
    for (let i = 0; i <= N; i++) {
      const u = i / 4;
      zs[i] = z(u);
      slope[i] = (z(u + 0.5) - z(u - 0.5));
      if (i) x += 0.25 / Math.sqrt(1 + slope[i] ** 2);
      xs[i] = x;
    }
    const xc = xs[N] / 2, yc = PH / 2;
    const X = new Float64Array(N + 1);
    for (let i = 0; i <= N; i++) X[i] = (xs[i] - xc) * F / (F - zs[i]);
    const a = ((s.rz || 0) * Math.PI) / 180, ca = Math.cos(a), sa = Math.sin(a);
    const cx = s.x + (PW * s.scale) / 2, cy = s.y + (PH * s.scale) / 2;
    let rnd = seed;
    const noise = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647 - 0.5);
    for (let py = 0; py < s.h; py++) {
      for (let px = 0; px < s.w; px++) {
        // Undo the turn and scale: camera coords relative to the page centre.
        const dx = px + 0.5 - cx, dy = py + 0.5 - cy;
        const qx = (dx * ca + dy * sa) / s.scale, qy = (-dx * sa + dy * ca) / s.scale;
        if (qx < X[0] - 1 || qx > X[N] + 1) continue;
        // X is increasing; binary search for the arc position.
        let lo = 0, hi = N;
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (X[m] <= qx) lo = m; else hi = m; }
        const i = lo;
        const t = yc + qy * (F - zs[i]) / F;
        if (t < 0 || t >= PH - 1) continue;
        const u = i / 4;
        const u0 = Math.min(PW - 2, Math.floor(u)), t0 = Math.floor(t), fu = u - u0, ft = t - t0;
        const shade = 0.62 + 0.38 / Math.sqrt(1 + 3 * slope[i] ** 2) - 0.06 * (t / PH);
        const o = (py * s.w + px) * 4;
        for (let k = 0; k < 3; k++) {
          const v00 = src[(t0 * PW + u0) * 4 + k], v10 = src[(t0 * PW + u0 + 1) * 4 + k];
          const v01 = src[((t0 + 1) * PW + u0) * 4 + k], v11 = src[((t0 + 1) * PW + u0 + 1) * 4 + k];
          const v = (v00 * (1 - fu) + v10 * fu) * (1 - ft) + (v01 * (1 - fu) + v11 * fu) * ft;
          d[o + k] = v * shade + noise() * 14;
        }
      }
    }
    ctx.putImageData(out, 0, 0);
    return c.toDataURL("image/jpeg", 0.82).split(",")[1];
  }, flat, back, s, PW, PH, p.n * 7919);
  writeFileSync(join(HERE, p.file), Buffer.from(jpeg, "base64"));
  console.log("wrote", p.file);
}
await browser.close();
