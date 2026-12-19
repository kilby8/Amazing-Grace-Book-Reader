// Makes the "crooked" Scan pages fixtures: phone-style photos of printed
// pages that are tilted, off-centre, shot at an angle, on busy or pale
// backgrounds, and set in different typefaces (italic, bold, old-style,
// typewriter, display serif, light sans). The text is original
// (crooked.json); the photos are rendered in Chrome with CSS 3D transforms
// and saved as JPEG. Only needed to rebuild the fixtures:
//
//   CHROME=/path/to/chrome FONTS=/path/to/fonts node make-crooked.mjs
//
// FONTS holds unpacked @fontsource packages (eb-garamond, im-fell-english,
// merriweather, special-elite, playfair-display, inter is a system font).
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const HERE = dirname(fileURLToPath(import.meta.url));
const FONTS = process.env.FONTS;
const data = JSON.parse(readFileSync(join(HERE, "crooked.json"), "utf8"));

const face = (family, dir, file, weight = 400, style = "normal") =>
  `@font-face{font-family:'${family}';src:url(data:font/woff2;base64,${readFileSync(join(FONTS, dir, "files", file)).toString("base64")});font-weight:${weight};font-style:${style}}`;
const FACES = [
  face("Garamond", "eb-garamond", "eb-garamond-latin-400-normal.woff2"),
  face("Garamond", "eb-garamond", "eb-garamond-latin-400-italic.woff2", 400, "italic"),
  face("Fell", "im-fell-english", "im-fell-english-latin-400-normal.woff2"),
  face("Merri", "merriweather", "merriweather-latin-700-normal.woff2", 700),
  face("Merri", "merriweather", "merriweather-latin-400-normal.woff2", 400),
  face("Elite", "special-elite", "special-elite-latin-400-normal.woff2"),
  face("Playfair", "playfair-display", "playfair-display-latin-400-normal.woff2"),
].join("\n");

const BACKS = {
  // Wood grain: busy stripes of several browns, the hardest case for
  // "paint the table white" because it isn't one even tone.
  wood: "background:repeating-linear-gradient(87deg,#6b4423 0 7px,#7a5230 7px 11px,#5c3a1e 11px 19px,#8a5f3a 19px 23px,#6e4826 23px 31px),#6b4423;",
  // Pale desk: close to the paper's own brightness.
  pale: "background:linear-gradient(120deg,#cfc7b8,#bdb4a3 60%,#c9c0ae);",
  // Patterned bedspread.
  cloth: "background:repeating-linear-gradient(45deg,#2d3f5c 0 14px,#3c5274 14px 28px),repeating-linear-gradient(-45deg,rgba(255,255,255,.08) 0 3px,transparent 3px 20px);background-blend-mode:overlay;",
  dark: "background:#2a2522;",
};

function pageHtml(p) {
  const font = {
    italic: "font-family:Garamond;font-style:italic;font-size:30px;line-height:1.45;",
    bold: "font-family:Merri;font-weight:700;font-size:25px;line-height:1.55;",
    oldstyle: "font-family:Fell;font-size:30px;line-height:1.45;",
    typewriter: "font-family:Elite;font-size:25px;line-height:1.6;",
    display: "font-family:Playfair;font-size:27px;line-height:1.5;",
    sans: "font-family:Inter;font-weight:300;font-size:25px;line-height:1.55;",
    serif: "font-family:Garamond;font-size:30px;line-height:1.45;",
  }[p.font];
  const paras = p.paras.map((t, i) => `<p style="margin:0;text-indent:${i ? "1.6em" : "0"}">${t}</p>`).join("");
  return `<div class="paper" style="${font}">
    <div style="display:flex;justify-content:space-between;font-size:18px;letter-spacing:.12em;margin-bottom:34px;font-style:normal;font-weight:400"><span>${data.title}</span><span>${p.n}</span></div>
    <div style="text-align:justify;hyphens:none">${paras}</div></div>`;
}

const browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true, args: ["--no-sandbox", "--allow-file-access-from-files"] });
const tab = await browser.newPage();
for (const p of data.pages) {
  const s = p.shot; // { w, h, back, x, y, scale, rx, ry, rz, light }
  await tab.setViewport({ width: s.w, height: s.h, deviceScaleFactor: 1 });
  await tab.setContent(`<!doctype html><html><head><style>${FACES}
    html,body{margin:0;width:100%;height:100%;overflow:hidden}
    body{${BACKS[s.back]}perspective:${s.persp || 1800}px}
    .paper{position:absolute;left:0;top:0;width:880px;min-height:1180px;box-sizing:border-box;padding:80px 80px;background:#f4efe4;color:#1d1a17;
      box-shadow:0 18px 40px rgba(0,0,0,.45);transform-origin:50% 50%;
      transform:translate(${s.x}px,${s.y}px) scale(${s.scale}) rotateX(${s.rx || 0}deg) rotateY(${s.ry || 0}deg) rotateZ(${s.rz || 0}deg)}
    .light{position:absolute;inset:0;pointer-events:none;background:${s.light || "linear-gradient(160deg,rgba(255,255,255,.06),rgba(0,0,0,.18))"}}
    .grain{position:absolute;inset:0;opacity:.18;pointer-events:none}
  </style></head><body>${pageHtml(p)}<div class="light"></div>
  <svg class="grain" width="100%" height="100%"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" seed="${p.n}"/></filter><rect width="100%" height="100%" filter="url(#n)"/></svg>
  </body></html>`, { waitUntil: "load" });
  await tab.evaluate(async () => {
    for (const f of ["30px Garamond", "italic 30px Garamond", "30px Fell", "700 25px Merri", "25px Elite", "27px Playfair"]) await document.fonts.load(f);
    await document.fonts.ready;
  });
  const buf = await tab.screenshot({ type: "jpeg", quality: 82 });
  writeFileSync(join(HERE, p.file), buf);
  console.log("wrote", p.file);
}
await browser.close();
