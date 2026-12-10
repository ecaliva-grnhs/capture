/**
 * Scan segmentation — find every physical item (card, photo, ticket…) lying
 * on a flatbed scan and describe where it is.
 *
 * Pure JS over an RGBA buffer so the same code runs in the browser (from a
 * canvas ImageData) and in Node tests (from a decoded PNG). No dependencies.
 *
 * Pipeline:
 *   1. downscale to a working size (detection doesn't need full resolution)
 *   2. estimate the scanner-bed colour from the border pixels (median)
 *   3. threshold: anything that isn't bed colour is foreground
 *   4. morphological close + hole fill so white card interiors stay solid
 *   5. connected components → one candidate per blob, small blobs dropped
 *   6. split blobs whose minimal rectangle is poorly filled (touching items)
 *   7. convex hull → minimum-area rotated rectangle per blob
 *
 * Output coordinates are in full-resolution pixels of the input image.
 */

const DEFAULTS = {
  /** Longest side of the working image used for detection. */
  workingSize: 700,
  /** Max per-channel distance from the bed colour still counted as bed. */
  threshold: 34,
  /** Opening radius (fraction of the working image's longest side): kills
   *  hairs, dust and the scanner-bed edge line without touching anything fat. */
  openRadius: 0.003,
  /** Closing radius (same units): seals pinholes in an item's outline. */
  closeRadius: 0.002,
  /** Background pockets thinner than this (same units) are gaps between
   *  items, not interiors, and are left open so touching items can split. */
  gapRadius: 0.02,
  /** Minimum blob area as a fraction of the working image area. */
  minAreaFraction: 0.004,
  /** Outlines covering less of their rectangle than this are not "boxy":
   *  they get split, and are never accepted as the result of a split. */
  splitFillRatio: 0.85,
  /** When at least this many items share a size, that size becomes a prior:
   *  stacked fragments of it are merged, flush multiples of it are split. */
  sizePriorMin: 3,
};

/**
 * @param {{data: Uint8ClampedArray|Uint8Array, width: number, height: number}} image
 * @param {Partial<typeof DEFAULTS>} [options]
 * @returns {{ background: number[], scale: number, working: {width:number,height:number},
 *            items: Array<{ id:number, bbox:{x:number,y:number,width:number,height:number},
 *                           quad:number[][], angle:number, width:number, height:number,
 *                           area:number, fill:number }> }}
 */
export function segmentScan(image, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const { width, height, data } = image;
  if (!width || !height || !data) throw new Error('segmentScan: bad image');

  const scale = Math.min(1, opts.workingSize / Math.max(width, height));
  const work = downscale(data, width, height, scale);
  const background = estimateBackground(work);
  const mask = foregroundMask(work, background, opts.threshold);

  const longest = Math.max(work.width, work.height);
  const px = (fraction) => Math.max(1, Math.round(fraction * longest));
  const rOpen = px(opts.openRadius);
  const rClose = px(opts.closeRadius);
  const opened = dilate(erode(mask, work.width, work.height, rOpen, true), work.width, work.height, rOpen);
  const closed = erode(dilate(opened, work.width, work.height, rClose), work.width, work.height, rClose);

  const minArea = opts.minAreaFraction * work.width * work.height;
  const blobs = labelComponents(closed, work.width, work.height)
    .filter((b) => b.area >= minArea)
    .flatMap((blob) =>
      refineBlob(blob, work.width, work.height, {
        minArea,
        fillRatio: opts.splitFillRatio,
        gapRadius: px(opts.gapRadius),
      })
    );

  const inv = 1 / scale;
  const rawItems = blobs.map((blob) =>
    itemFromQuad(
      blob.rect.corners.map(([x, y]) => [x * inv, y * inv]),
      width,
      height,
      { area: blob.area * inv * inv, fill: blob.fill, boxy: blob.boxy }
    )
  );

  const items = dropNested(applySizePrior(rawItems, width, height, opts.sizePriorMin))
    // Reading order: rows top-to-bottom, then left-to-right within a row.
    .sort((a, b) => {
      const rowTol = Math.min(a.height, b.height) * 0.5;
      if (Math.abs(a.bbox.y - b.bbox.y) > rowTol) return a.bbox.y - b.bbox.y;
      return a.bbox.x - b.bbox.x;
    })
    .map((item, i) => ({ id: i + 1, ...item }));

  return {
    background,
    scale,
    working: { width: work.width, height: work.height },
    items,
  };
}

// ---------------------------------------------------------------------------
// Raster helpers
// ---------------------------------------------------------------------------

/** Box-filter downscale to RGB (alpha dropped). */
function downscale(data, width, height, scale) {
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(w * h * 3);
  if (scale === 1) {
    for (let i = 0, j = 0; i < width * height; i++, j += 4) {
      out[i * 3] = data[j];
      out[i * 3 + 1] = data[j + 1];
      out[i * 3 + 2] = data[j + 2];
    }
    return { data: out, width: w, height: h };
  }
  for (let y = 0; y < h; y++) {
    const sy0 = Math.floor(y / scale);
    const sy1 = Math.min(height, Math.max(sy0 + 1, Math.floor((y + 1) / scale)));
    for (let x = 0; x < w; x++) {
      const sx0 = Math.floor(x / scale);
      const sx1 = Math.min(width, Math.max(sx0 + 1, Math.floor((x + 1) / scale)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let p = (sy * width + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx++, p += 4) {
          r += data[p];
          g += data[p + 1];
          b += data[p + 2];
          n++;
        }
      }
      const o = (y * w + x) * 3;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
    }
  }
  return { data: out, width: w, height: h };
}

/**
 * Median colour of a border band. Items often touch the edge of a scan, so a
 * mean would be pulled toward them; the median ignores them as long as more
 * than half of the border is bed.
 */
export function estimateBackground({ data, width, height }) {
  const band = Math.max(2, Math.round(Math.min(width, height) * 0.02));
  const channels = [[], [], []];
  const push = (x, y) => {
    const p = (y * width + x) * 3;
    channels[0].push(data[p]);
    channels[1].push(data[p + 1]);
    channels[2].push(data[p + 2]);
  };
  for (let y = 0; y < height; y++) {
    const edge = y < band || y >= height - band;
    for (let x = 0; x < width; x++) {
      if (edge || x < band || x >= width - band) push(x, y);
    }
  }
  return channels.map((c) => {
    c.sort((a, b) => a - b);
    return c[c.length >> 1];
  });
}

function foregroundMask({ data, width, height }, bg, threshold) {
  const mask = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < width * height; i++, p += 3) {
    const d = Math.max(
      Math.abs(data[p] - bg[0]),
      Math.abs(data[p + 1] - bg[1]),
      Math.abs(data[p + 2] - bg[2])
    );
    mask[i] = d > threshold ? 1 : 0;
  }
  return mask;
}

/** Separable square max filter. */
function dilate(mask, width, height, r) {
  return rankFilter(mask, width, height, r, 1, false);
}

/**
 * Separable square min filter. With `outsideIsBackground` the world beyond
 * the image edge counts as background, so anything within `r` of the edge
 * erodes too: that is what lets an opening remove a thin line that runs
 * along the edge of the scan (a following dilation regrows real items
 * from their interior, but a line has no interior to regrow from).
 */
function erode(mask, width, height, r, outsideIsBackground = false) {
  return rankFilter(mask, width, height, r, 0, outsideIsBackground);
}

function rankFilter(mask, width, height, r, target, outsideIsTarget) {
  // A binary max/min filter: a pixel takes `target` if any pixel in its
  // window equals `target`. Done with running counts along each axis.
  const tmp = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let count = outsideIsTarget ? 2 * r : 0;
    for (let x = -r; x < width; x++) {
      const enter = x + r;
      const leave = x - r - 1;
      if (enter < width ? mask[row + enter] === target : outsideIsTarget) count++;
      if (leave >= 0 ? mask[row + leave] === target : outsideIsTarget) count--;
      if (x >= 0) tmp[row + x] = count > 0 ? target : 1 - target;
    }
  }
  const out = new Uint8Array(width * height);
  for (let x = 0; x < width; x++) {
    let count = outsideIsTarget ? 2 * r : 0;
    for (let y = -r; y < height; y++) {
      const enter = y + r;
      const leave = y - r - 1;
      if (enter < height ? tmp[enter * width + x] === target : outsideIsTarget) count++;
      if (leave >= 0 ? tmp[leave * width + x] === target : outsideIsTarget) count--;
      if (y >= 0) out[y * width + x] = count > 0 ? target : 1 - target;
    }
  }
  return out;
}

/**
 * Mark every background pixel not connected to the border as foreground
 * (a card's white interior is a hole in the mask until this runs).
 */
export function fillHoles(mask, width, height, open = {}) {
  const { top = true, bottom = true, left = true, right = true } = open;
  const reached = new Uint8Array(width * height);
  const stack = [];
  const seed = (i) => {
    if (!mask[i] && !reached[i]) {
      reached[i] = 1;
      stack.push(i);
    }
  };
  for (let x = 0; x < width; x++) {
    if (top) seed(x);
    if (bottom) seed((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    if (left) seed(y * width);
    if (right) seed(y * width + width - 1);
  }
  while (stack.length) {
    const i = stack.pop();
    const x = i % width;
    const y = (i - x) / width;
    if (x > 0) seed(i - 1);
    if (x < width - 1) seed(i + 1);
    if (y > 0) seed(i - width);
    if (y < height - 1) seed(i + width);
  }
  for (let i = 0; i < mask.length; i++) if (!mask[i] && !reached[i]) mask[i] = 1;
  return mask;
}

/**
 * 8-connected components. Each blob records its area and pixel indices.
 */
export function labelComponents(mask, width, height) {
  const labels = new Int32Array(width * height);
  const blobs = [];
  const stack = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    const label = blobs.length + 1;
    const pixels = [];
    labels[start] = label;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop();
      const x = i % width;
      const y = (i - x) / width;
      pixels.push(i);
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width || (!dx && !dy)) continue;
          const j = ny * width + nx;
          if (mask[j] && !labels[j]) {
            labels[j] = label;
            stack.push(j);
          }
        }
      }
    }
    blobs.push({ area: pixels.length, pixels });
  }
  return blobs;
}

/** Crop a blob's pixels into its own little mask. */
function localMask(blob, width) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const i of blob.pixels) {
    const x = i % width;
    const y = (i - x) / width;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const local = new Uint8Array(cw * ch);
  for (const i of blob.pixels) {
    const x = i % width;
    const y = (i - x) / width;
    local[(y - y0) * cw + (x - x0)] = 1;
  }
  return { local, x0, y0, cw, ch };
}

/** Foreground pixels with a 4-neighbour outside the mask (or the crop edge). */
function boundaryOf(mask, cw, ch, x0, y0) {
  const out = [];
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const i = y * cw + x;
      if (!mask[i]) continue;
      if (x === 0 || y === 0 || x === cw - 1 || y === ch - 1 ||
          !mask[i - 1] || !mask[i + 1] || !mask[i - cw] || !mask[i + cw]) {
        out.push([x + x0, y + y0]);
      }
    }
  }
  return out;
}

/**
 * Fill a blob's holes, but only the ones that look like an item's interior:
 * fat pockets (survive an erosion by `gapRadius`) or tiny specks. Thin
 * pockets are the gaps between items that happen to be enclosed by other
 * items, and must stay open so the erosion split below can find them.
 */
function fillInteriors(local, cw, ch, gapRadius, speckArea, open) {
  const filled = fillHoles(local.slice(), cw, ch, open);
  const holes = new Uint8Array(cw * ch);
  let any = false;
  for (let i = 0; i < holes.length; i++) {
    holes[i] = filled[i] && !local[i] ? 1 : 0;
    any = any || holes[i] === 1;
  }
  if (!any) return { filled, interiors: filled };

  const fat = erode(holes, cw, ch, gapRadius);
  const interiors = local.slice();
  for (const hole of labelComponents(holes, cw, ch)) {
    const keep = hole.area < speckArea || hole.pixels.some((i) => fat[i]);
    if (keep) for (const i of hole.pixels) interiors[i] = 1;
  }
  return { filled, interiors };
}

/**
 * Turn a raw blob into one or more items.
 *
 * Items lying flush together — or bridged by a bead strand, a shadow, a
 * stray hair — come out of labelling as one blob whose minimal rectangle is
 * mostly empty. Erode until the bridge breaks, grow each piece back inside
 * the original blob, and refine the pieces recursively.
 */
function refineBlob(blob, width, height, params, depth = 0) {
  const { minArea, fillRatio, gapRadius } = params;
  const { local, x0, y0, cw, ch } = localMask(blob, width);
  // An item cut off by the edge of the scan has its interior "open" on that
  // side; don't let background leak in from there when filling holes.
  const open = {
    left: x0 > 0,
    top: y0 > 0,
    right: x0 + cw < width,
    bottom: y0 + ch < height,
  };
  const { filled, interiors } = fillInteriors(local, cw, ch, gapRadius, minArea / 4, open);
  let filledArea = 0;
  for (let i = 0; i < filled.length; i++) filledArea += filled[i];
  const boundary = boundaryOf(filled, cw, ch, x0, y0);
  const hull = convexHull(boundary);
  const rect = minAreaRect(hull);
  if (!rect) return [];
  const item = {
    area: filledArea,
    boundary,
    rect,
    fill: filledArea / rect.area,
    // How much of its rectangle the outline itself covers: ~1 for anything
    // rectangular whatever its colours, well below for an L of two items.
    boxy: polygonArea(hull) / rect.area,
  };
  if (depth >= 3) return [item];
  const wellShaped = item.boxy >= fillRatio;

  const step = Math.max(2, Math.round(Math.min(cw, ch) * 0.02));
  for (let r = step; r < Math.min(cw, ch) / 4; r += step) {
    const eroded = labelComponents(erode(interiors, cw, ch, r), cw, ch);
    const largest = Math.max(0, ...eroded.map((p) => p.area));
    // Crumbs (a bead, a corner of a shadow) don't get to be pieces; their
    // pixels go to whichever real piece reaches them in the reconstruction.
    const parts = eroded.filter((p) => p.area >= Math.max(minArea / 4, largest * 0.15));
    if (parts.length < 2) continue;

    // Geodesic reconstruction: every part grows back inside the blob, each
    // pixel going to whichever part reaches it first.
    const owner = new Int32Array(cw * ch);
    let frontier = [];
    parts.forEach((p, idx) => {
      for (const i of p.pixels) { owner[i] = idx + 1; frontier.push(i); }
    });
    while (frontier.length) {
      const next = [];
      for (const i of frontier) {
        const x = i % cw;
        const y = (i - x) / cw;
        const o = owner[i];
        const claim = (j) => { if (interiors[j] && !owner[j]) { owner[j] = o; next.push(j); } };
        if (x > 0) claim(i - 1);
        if (x < cw - 1) claim(i + 1);
        if (y > 0) claim(i - cw);
        if (y < ch - 1) claim(i + cw);
      }
      frontier = next;
    }

    // Each piece keeps only what survives a small opening, so a thin bridge
    // that was claimed by a piece doesn't drag its rectangle out of shape.
    const pieces = parts.map(() => ({ area: 0, pixels: [] }));
    const pieceMask = new Uint8Array(cw * ch);
    for (let idx = 1; idx <= parts.length; idx++) {
      pieceMask.fill(0);
      for (let i = 0; i < owner.length; i++) if (owner[i] === idx) pieceMask[i] = 1;
      const kept = dilate(erode(pieceMask, cw, ch, step), cw, ch, step);
      const piece = pieces[idx - 1];
      for (let i = 0; i < kept.length; i++) {
        if (!kept[i] || !pieceMask[i]) continue;
        const x = i % cw;
        const y = (i - x) / cw;
        piece.area++;
        piece.pixels.push((y + y0) * width + (x + x0));
      }
    }
    const kept = pieces.filter((p) => p.area >= minArea);
    if (kept.length < 2) continue;
    const sub = kept.flatMap((p) => refineBlob(p, width, height, params, depth + 1));
    // Believe the split only if it yields boxy pieces. A boxy parent (flush
    // neighbours, or one card erosion merely chewed) additionally needs the
    // pieces to account for its rectangle; an L-shaped parent can't.
    const rectSum = sub.reduce((t, s) => t + s.rect.area, 0);
    const tidy =
      sub.length >= 2 &&
      sub.every((s) => s.boxy >= fillRatio && s.rect.area >= 0.1 * item.rect.area) &&
      (!wellShaped || rectSum >= 0.8 * item.rect.area);
    if (tidy) return sub;
    if (wellShaped) break;
  }
  return [item];
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

/** Build an item record from a rectangle's four corners (full-res pixels). */
function itemFromQuad(quad, imageWidth, imageHeight, extra = {}) {
  const xs = quad.map((p) => p[0]);
  const ys = quad.map((p) => p[1]);
  const x = Math.max(0, Math.floor(Math.min(...xs)));
  const y = Math.max(0, Math.floor(Math.min(...ys)));
  const width = Math.hypot(quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]);
  const height = Math.hypot(quad[3][0] - quad[0][0], quad[3][1] - quad[0][1]);
  return {
    bbox: {
      x,
      y,
      width: Math.min(imageWidth, Math.ceil(Math.max(...xs))) - x,
      height: Math.min(imageHeight, Math.ceil(Math.max(...ys))) - y,
    },
    quad,
    angle: (Math.atan2(quad[1][1] - quad[0][1], quad[1][0] - quad[0][0]) * 180) / Math.PI,
    width,
    height,
    area: width * height,
    fill: 1,
    boxy: 1,
    ...extra,
  };
}

/** Drop any item whose box lies almost entirely inside another's. */
export function dropNested(items, minOverlap = 0.85) {
  return items.filter((a, i) =>
    !items.some((b, j) => {
      if (i === j) return false;
      const ax1 = a.bbox.x + a.bbox.width, ay1 = a.bbox.y + a.bbox.height;
      const bx1 = b.bbox.x + b.bbox.width, by1 = b.bbox.y + b.bbox.height;
      const ow = Math.max(0, Math.min(ax1, bx1) - Math.max(a.bbox.x, b.bbox.x));
      const oh = Math.max(0, Math.min(ay1, by1) - Math.max(a.bbox.y, b.bbox.y));
      const aArea = a.bbox.width * a.bbox.height;
      const bArea = b.bbox.width * b.bbox.height;
      // The smaller of two near-identical boxes goes; ties broken by index.
      return (ow * oh) / aArea >= minOverlap && (aArea < bArea || (aArea === bArea && i > j));
    })
  );
}

const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(a, b);

/**
 * Sheets of cards are the common case, and on a sheet every item is the same
 * size. When enough items agree on a size, use it to repair what the raster
 * stage can't decide on its own: two stacked fragments whose union is one
 * unit get merged (a pale card whose middle vanished into the bed), and an
 * item that is a whole-number multiple of a unit gets cut into units (cards
 * lying flush with no visible seam). Mixed scans with no dominant size are
 * left untouched.
 */
export function applySizePrior(items, imageWidth, imageHeight, minCount, tol = 0.12) {
  if (items.length < Math.max(2, minCount)) return items;

  // Largest cluster of items agreeing on width and height.
  let unit = null;
  for (const a of items) {
    const members = items.filter((b) => near(a.width, b.width, tol) && near(a.height, b.height, tol));
    if (members.length >= minCount && (!unit || members.length > unit.members.length)) {
      unit = { members };
    }
  }
  if (!unit) return items;
  const median = (arr) => arr.slice().sort((p, q) => p - q)[arr.length >> 1];
  unit.width = median(unit.members.map((m) => m.width));
  unit.height = median(unit.members.map((m) => m.height));

  let out = items.slice();

  // Merge stacked / side-by-side fragments whose union is one unit.
  for (let changed = true; changed; ) {
    changed = false;
    outer: for (let i = 0; i < out.length; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const a = out[i], b = out[j];
        if (a.width > unit.width * (1 + tol) || b.width > unit.width * (1 + tol)) continue;
        if (a.height > unit.height * (1 + tol) || b.height > unit.height * (1 + tol)) continue;
        const ux = Math.min(a.bbox.x, b.bbox.x);
        const uy = Math.min(a.bbox.y, b.bbox.y);
        const uw = Math.max(a.bbox.x + a.bbox.width, b.bbox.x + b.bbox.width) - ux;
        const uh = Math.max(a.bbox.y + a.bbox.height, b.bbox.y + b.bbox.height) - uy;
        if (!near(uw, unit.width, tol) || !near(uh, unit.height, tol)) continue;
        // Both must already be fragments: the union is bigger than either.
        if (uw * uh < 1.2 * Math.max(a.bbox.width * a.bbox.height, b.bbox.width * b.bbox.height)) continue;
        const rect = minAreaRect(convexHull(a.quad.concat(b.quad)), false);
        out.splice(j, 1);
        out.splice(i, 1, itemFromQuad(rect.corners, imageWidth, imageHeight, {
          area: a.area + b.area,
          fill: (a.area + b.area) / rect.area,
          boxy: Math.min(a.boxy, b.boxy),
          merged: true,
        }));
        changed = true;
        break outer;
      }
    }
  }

  // Split flush multiples: an item that is a grid of units (2 wide, 3 tall,
  // 2x2…) is cut along straight lines into units.
  out = out.flatMap((item) => {
    const cols = Math.max(1, Math.round(item.width / unit.width));
    const rows = Math.max(1, Math.round(item.height / unit.height));
    if (cols * rows < 2) return [item];
    if (!near(item.width, cols * unit.width, tol) || !near(item.height, rows * unit.height, tol)) return [item];
    const [c0, c1, c2, c3] = item.quad;
    const lerp = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
    const at = (sx, sy) => lerp(lerp(c0, c1, sx), lerp(c3, c2, sx), sy);
    const pieces = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const quad = [
          at(c / cols, r / rows),
          at((c + 1) / cols, r / rows),
          at((c + 1) / cols, (r + 1) / rows),
          at(c / cols, (r + 1) / rows),
        ];
        pieces.push(itemFromQuad(quad, imageWidth, imageHeight, {
          area: item.area / (cols * rows),
          fill: item.fill,
          boxy: item.boxy,
          split: true,
        }));
      }
    }
    return pieces;
  });

  return out;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/** Shoelace area of a simple polygon. */
export function polygonArea(points) {
  let twice = 0;
  for (let i = 0, n = points.length; i < n; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % n];
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}

/** Andrew's monotone chain. Returns hull points in counter-clockwise order. */
export function convexHull(points) {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Minimum-area bounding rectangle of a convex polygon (rotating calipers over
 * hull edges). Corner order: top-left, top-right, bottom-right, bottom-left
 * in the rectangle's own frame; `angle` is the rectangle's tilt in degrees,
 * normalised to (-45, 45] so "upright" items have a small angle.
 */
export function minAreaRect(hull, pixelCentres = true) {
  if (hull.length < 3) return null;
  const half = pixelCentres ? 0.5 : 0;
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const [x1, y1] = hull[i];
    const [x2, y2] = hull[(i + 1) % hull.length];
    const len = Math.hypot(x2 - x1, y2 - y1);
    if (!len) continue;
    const ux = (x2 - x1) / len, uy = (y2 - y1) / len; // edge direction
    const vx = -uy, vy = ux; // normal
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const [x, y] of hull) {
      const u = x * ux + y * uy;
      const v = x * vx + y * vy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    // Pixel centres → pixel extents.
    const w = maxU - minU + 2 * half, h = maxV - minV + 2 * half;
    if (!best || w * h < best.area) best = { area: w * h, ux, uy, vx, vy, minU, maxU, minV, maxV };
  }
  if (!best) return null;

  const { ux, uy, vx, vy } = best;
  const minU = best.minU - half, maxU = best.maxU + half;
  const minV = best.minV - half, maxV = best.maxV + half;
  const corner = (u, v) => [u * ux + v * vx, u * uy + v * vy];
  let corners = [corner(minU, minV), corner(maxU, minV), corner(maxU, maxV), corner(minU, maxV)];
  let width = maxU - minU, height = maxV - minV;
  let angle = (Math.atan2(uy, ux) * 180) / Math.PI;

  // Normalise so the first edge is the "top" edge and angle ∈ (-45, 45].
  while (angle <= -45) { angle += 90; corners = [corners[1], corners[2], corners[3], corners[0]]; [width, height] = [height, width]; }
  while (angle > 45) { angle -= 90; corners = [corners[3], corners[0], corners[1], corners[2]]; [width, height] = [height, width]; }
  // Ensure corners run clockwise in screen space (y down) starting top-left.
  const cx = corners.reduce((s, p) => s + p[0], 0) / 4;
  const cy = corners.reduce((s, p) => s + p[1], 0) / 4;
  corners.sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  // After angular sort from -π: order is left-ish → … ; rotate so top-left first.
  const tl = corners.reduce((bi, p, i, arr) => (p[0] + p[1] < arr[bi][0] + arr[bi][1] ? i : bi), 0);
  corners = corners.slice(tl).concat(corners.slice(0, tl));
  width = Math.hypot(corners[1][0] - corners[0][0], corners[1][1] - corners[0][1]);
  height = Math.hypot(corners[3][0] - corners[0][0], corners[3][1] - corners[0][1]);
  angle = (Math.atan2(corners[1][1] - corners[0][1], corners[1][0] - corners[0][0]) * 180) / Math.PI;

  return { corners, width, height, angle, area: width * height };
}

export { DEFAULTS as SEGMENT_DEFAULTS };
