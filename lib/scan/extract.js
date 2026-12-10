/**
 * Cut one detected item out of a scan.
 *
 * Takes the full-resolution RGBA scan and an item from `segmentScan` and
 * produces an upright RGBA image of just that item: the rectangle is
 * de-rotated (bilinear resampling) and anything outside it is transparent,
 * so the background is gone and the file drops straight into a collection.
 *
 * Pure JS over typed arrays — runs in the browser (ImageData) and in Node.
 */

/**
 * @param {{data: Uint8ClampedArray|Uint8Array, width: number, height: number}} image
 * @param {{quad: number[][]}} item   corners: top-left, top-right, bottom-right, bottom-left
 * @param {{ pad?: number, cornerRadius?: number, maxSize?: number }} [options]
 *   pad          pixels of extra margin around the rectangle (negative trims)
 *   cornerRadius pixels of rounded corner to feather (most cards have ~1-2% of width)
 *   maxSize      cap on the longest output side (downsamples if exceeded)
 * @returns {{ data: Uint8ClampedArray, width: number, height: number }}
 */
export function extractItem(image, item, options = {}) {
  const { pad = 0, cornerRadius = 0, maxSize = Infinity } = options;
  const [c0, c1, , c3] = item.quad;

  // Rectangle frame: u runs along the top edge, v down the left edge.
  const w0 = Math.hypot(c1[0] - c0[0], c1[1] - c0[1]);
  const h0 = Math.hypot(c3[0] - c0[0], c3[1] - c0[1]);
  if (!(w0 > 0 && h0 > 0)) throw new Error('extractItem: degenerate item');
  const ux = (c1[0] - c0[0]) / w0, uy = (c1[1] - c0[1]) / w0;
  const vx = (c3[0] - c0[0]) / h0, vy = (c3[1] - c0[1]) / h0;

  const fullW = w0 + 2 * pad;
  const fullH = h0 + 2 * pad;
  const scale = Math.min(1, maxSize / Math.max(fullW, fullH));
  const outW = Math.max(1, Math.round(fullW * scale));
  const outH = Math.max(1, Math.round(fullH * scale));
  const out = new Uint8ClampedArray(outW * outH * 4);

  const { data, width, height } = image;
  const radius = Math.max(0, cornerRadius) * scale;

  for (let y = 0; y < outH; y++) {
    // Sample at pixel centres; v is measured from the padded top edge.
    const v = (y + 0.5) / scale - pad;
    for (let x = 0; x < outW; x++) {
      const u = (x + 0.5) / scale - pad;
      const sx = c0[0] + u * ux + v * vx;
      const sy = c0[1] + u * uy + v * vy;
      const o = (y * outW + x) * 4;
      let alpha = coverage(sx, sy, width, height);
      if (radius > 0) alpha *= roundedCornerCoverage(x + 0.5, y + 0.5, outW, outH, radius);
      if (alpha <= 0) continue;
      sampleBilinear(data, width, height, sx - 0.5, sy - 0.5, out, o);
      out[o + 3] = Math.round(out[o + 3] * alpha);
    }
  }
  return { data: out, width: outW, height: outH };
}

/** 1 inside the source image, feathering to 0 across the last pixel. */
function coverage(x, y, width, height) {
  const dx = Math.min(x, width - x);
  const dy = Math.min(y, height - y);
  const d = Math.min(dx, dy);
  if (d <= 0) return 0;
  return d >= 1 ? 1 : d;
}

/** Anti-aliased alpha for a rounded-rectangle corner mask. */
function roundedCornerCoverage(x, y, w, h, r) {
  const cx = x < r ? r : x > w - r ? w - r : x;
  const cy = y < r ? r : y > h - r ? h - r : y;
  if (cx === x || cy === y) return 1;
  const d = Math.hypot(x - cx, y - cy) - r;
  return d <= -0.5 ? 1 : d >= 0.5 ? 0 : 0.5 - d;
}

function sampleBilinear(data, width, height, x, y, out, o) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const x1 = x0 + 1, y1 = y0 + 1;
  const cx0 = clamp(x0, width), cx1 = clamp(x1, width);
  const cy0 = clamp(y0, height), cy1 = clamp(y1, height);
  const p00 = (cy0 * width + cx0) * 4, p10 = (cy0 * width + cx1) * 4;
  const p01 = (cy1 * width + cx0) * 4, p11 = (cy1 * width + cx1) * 4;
  const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy);
  const w01 = (1 - fx) * fy, w11 = fx * fy;
  for (let c = 0; c < 4; c++) {
    out[o + c] = data[p00 + c] * w00 + data[p10 + c] * w10 + data[p01 + c] * w01 + data[p11 + c] * w11;
  }
}

const clamp = (i, n) => (i < 0 ? 0 : i >= n ? n - 1 : i);

/** Name suffixes that stay after the first name: Griffey-Ken-Jr. */
const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);

/** Letters, digits and hyphens only; spaces become hyphens, the rest is dropped. */
export function namePart(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’.]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * A person's name as `Last-First[-Suffix]`: "Ozzie Smith" → "Smith-Ozzie",
 * "Ken Griffey Jr." → "Griffey-Ken-Jr". One word, or more than four, is
 * left in its own order (a team card, a landmark, a set name).
 */
export function lastFirst(name) {
  const words = namePart(name).split('-').filter(Boolean);
  if (words.length < 2 || words.length > 4) return words.join('-');
  const suffix = SUFFIXES.has(words[words.length - 1].toLowerCase()) ? words.pop() : null;
  if (words.length < 2) return [...words, suffix].filter(Boolean).join('-');
  const last = words.pop();
  return [last, ...words, suffix].filter(Boolean).join('-');
}

/**
 * Suggested file name for an item: `Smith-Ozzie_1988_Cardinals_Topps.png`
 * from identified metadata (subject as Last-First, then year, team, brand;
 * missing fields are skipped), else the title, else `item-03.png`.
 */
export function itemFileName(index, meta) {
  const subject = meta?.subject ? lastFirst(meta.subject) : '';
  const year = /\d{4}/.exec(String(meta?.year ?? ''))?.[0] || '';
  const parts = [subject, year, namePart(meta?.team), namePart(meta?.brand)].filter(Boolean);
  if (!parts.length && meta?.title) parts.push(namePart(meta.title));
  const base = parts.length ? parts.join('_') : `item-${String(index).padStart(2, '0')}`;
  return `${base}.png`;
}
