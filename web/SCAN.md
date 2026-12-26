# Scan pages

Turn photos of a printed book into a book you can listen to.

**Where:** Library → **Scan pages** (or choose / drop photos with **Add book**).

## How it works

1. Take a photo of each page, or choose photos already on the device. Photos
   are put in file-name order (phones number them in the order they were
   taken) and can be moved with the arrows or dragged on a computer.
2. Each photo is read **in the browser** with [Tesseract.js] 5.1.1
   (WebAssembly, English `4.0.0_best_int` data, about 5 MB, fetched once
   from jsDelivr and then cached by the browser). Nothing is uploaded until
   the book is saved.
3. Before reading, the photo is squared up (`preparePhoto` in
   `public/scan.js`, maths in `public/scan-geometry.js`):
   - turned upright using its EXIF orientation;
   - the sheet of paper is found (the bright, even region; wood grain and
     patterned cloth are told apart by how busy they are) and cut out
     along its own four edges with a perspective warp, so a page that is
     turned, off to one side, small in the frame or shot at an angle comes
     out as a flat, upright rectangle, and the table is gone;
   - a close-up whose page runs off the photo can't be cut out, but the
     table showing round it is painted white;
   - any tilt left in the lines of print is levelled (the angle at which
     the ink piles up into the sharpest rows);
   - lines that still bend (a page curling down into the spine, or
     bulging up in the middle, as an open book does) are straightened
     (`bendField` / `unbendRGBA`): the page is cut into narrow upright
     strips, the lines of print in each are matched against the strip
     beside it to see how far they rise or dip, a smooth surface is
     fitted to all of that, and each column is moved up or down (and
     stretched across where the print is squeezed) until every line runs
     straight. A page whose lines bend by less than a sixth of the gap
     between lines is left exactly as it was;
   - the print is scaled so lines are about 58 px apart, the size
     Tesseract reads best, whatever the typeface or how far away the photo
     was taken;
   - the lighting is flattened (each pixel divided by the brightness
     around it, so a shadow or dim corner becomes plain paper) and the
     contrast stretched.
4. A weak read (few words or low confidence) is tried again at another
   size, then sideways and upside down, then with heavier strokes (thin or
   faded type), then the old way without squaring up. The best read wins.
5. The text is tidied (`public/scan-text.js`): running heads and page numbers
   come out (the printed number is kept as the page label), words hyphenated
   at line ends are mended, specks at the paper's edge are dropped, lines are
   joined into paragraphs using indents, a bar read for a capital I is
   fixed, and an italic h read as a b is mended where the b can't be right
   ("tbe", "bis", "be was", "she bad been"). Words split across two pages are mended when the book is made.
6. Pages the reader is less sure of are marked **Check this page** with the
   text open to fix. If the printed page numbers say the photos are out of
   order, **Put in page order** appears.
7. **Make book** builds an EPUB 3 (one page per spine item, printed page
   numbers in the page list) and saves it through the normal upload, so it
   lives in My books, can be shared, and plays with every voice. The player
   counts a scanned book in pages, not chapters.

## Setup

No server changes beyond the content security policy, which must allow the
OCR engine in **both** `server.js` and the deploy kit's `vercel.json`:

- `script-src` adds `'wasm-unsafe-eval'`
- `connect-src` adds `https://cdn.jsdelivr.net`

## Tests

`npm run test:scan` (`CHROME=… CDN_DIR=… node test-scan.mjs`). Without
CHROME/CDN_DIR only the text and EPUB rules run. For the browser part,
CDN_DIR also needs the unpacked npm packages `tesseract.js@5.1.1`,
`tesseract.js-core@5.1.1` and `@tesseract.js-data/eng@1.0.0` under
`CDN_DIR/npm/<package>/` (`test-cdn.mjs` serves them as jsDelivr).

Fixtures in `test-fixtures/scan/` are photos of four printed pages of
original text (`pages.json`): `IMG_*` are ordinary phone photos (one
sideways, two out of order), `DIM_*` are dim, blurred, tilted, curled and
low resolution. `CROOKED_*` (`crooked.json`, made by `make-crooked.mjs`)
are crooked photos: turned up to 33°, off-centre, small in the frame, shot
at an angle, on wood grain, patterned cloth and a pale desk, close-ups
running off the photo, set in italic, bold, old-style, typewriter,
display-serif and light sans type. `CURVED_*` (`curved.json`, made by
`make-curved.mjs`) are photos of an open book: lines curling into the
spine on either side, a page bulging in the middle, both at once, a deep
curl and a gentle one.

Results on 2026-12-19: ordinary photos 100% of words right, dim ones
97–98%, crooked ones 98.7% on average (every one at least 91%; before the
squaring-up, 57%), about 1.6 s a page for the crooked ones.

Results on 2026-12-26: curved pages 98.6% of words right on average
(every one at least 96%; before the straightening, 95.0%, worst 88.9%),
about 1.5 s a page. Ordinary, dim and crooked photos read exactly as
before.

## Limits

- English only for now (other languages are one more data file each).
- Handwriting, blackletter and script type, and pages with pictures or
  columns read less well; tables come out as plain lines.
- Some italic faces still trip Tesseract on a few letters (e and c, h and
  b in real words like "bills"); those pages may be marked Check this page.
- Bent lines are straightened, but print very close to a deep spine is
  also squeezed and shaded, and the last letter or two of a line there
  can still be misread.
- Two pages in one photo work but read better as one page per photo.
- iPhone HEIC photos open on the phone itself; a desktop browser that can't
  open HEIC says so.

[Tesseract.js]: https://github.com/naptha/tesseract.js
