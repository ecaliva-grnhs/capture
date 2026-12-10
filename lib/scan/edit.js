/**
 * Hand edits to a detected rectangle: resize from a corner, move, rotate,
 * or make a new one. Everything stays a true rectangle (the cutout code
 * assumes one) and in full-resolution pixel coordinates. Pure JS, no DOM.
 */

import { itemFromQuad } from './segment.js';

/** Local frame of a quad: origin, unit vectors along its top and left edges, and its size. */
export function frameOf(quad) {
  const [c0, c1, , c3] = quad;
  const w = Math.hypot(c1[0] - c0[0], c1[1] - c0[1]);
  const h = Math.hypot(c3[0] - c0[0], c3[1] - c0[1]);
  const u = w > 0 ? [(c1[0] - c0[0]) / w, (c1[1] - c0[1]) / w] : [1, 0];
  const v = h > 0 ? [(c3[0] - c0[0]) / h, (c3[1] - c0[1]) / h] : [-u[1], u[0]];
  return { origin: c0, u, v, w, h };
}

/** Four corners from a frame (origin, u, v, w, h). */
export function quadFromFrame({ origin, u, v, w, h }) {
  const at = (a, b) => [origin[0] + a * u[0] + b * v[0], origin[1] + a * u[1] + b * v[1]];
  return [at(0, 0), at(w, 0), at(w, h), at(0, h)];
}

/** Express a point in a frame's local (u, v) coordinates. */
export function toLocal(frame, [x, y]) {
  const dx = x - frame.origin[0], dy = y - frame.origin[1];
  return [dx * frame.u[0] + dy * frame.u[1], dx * frame.v[0] + dy * frame.v[1]];
}

/**
 * Drag corner `index` (0 top-left … 3 bottom-left, clockwise) to `point`.
 * The opposite corner stays put, the two neighbours slide along their edges,
 * so the rectangle keeps its angle. Never thinner than `minSize`.
 */
export function resizeCorner(quad, index, point, minSize = 8) {
  const f = frameOf(quad);
  const [a, b] = toLocal(f, point);
  // Local extents before the drag: x in [0, w], y in [0, h].
  let x0 = 0, y0 = 0, x1 = f.w, y1 = f.h;
  if (index === 0) { x0 = a; y0 = b; }
  if (index === 1) { x1 = a; y0 = b; }
  if (index === 2) { x1 = a; y1 = b; }
  if (index === 3) { x0 = a; y1 = b; }
  if (x1 - x0 < minSize) { if (index === 1 || index === 2) x1 = x0 + minSize; else x0 = x1 - minSize; }
  if (y1 - y0 < minSize) { if (index === 2 || index === 3) y1 = y0 + minSize; else y0 = y1 - minSize; }
  const origin = [f.origin[0] + x0 * f.u[0] + y0 * f.v[0], f.origin[1] + x0 * f.u[1] + y0 * f.v[1]];
  return quadFromFrame({ origin, u: f.u, v: f.v, w: x1 - x0, h: y1 - y0 });
}

/** Translate every corner. */
export function moveQuad(quad, dx, dy) {
  return quad.map(([x, y]) => [x + dx, y + dy]);
}

/** Rotate about the centre by `degrees` (clockwise on screen). */
export function rotateQuad(quad, degrees) {
  const [cx, cy] = centreOf(quad);
  const a = (degrees * Math.PI) / 180;
  const cos = Math.cos(a), sin = Math.sin(a);
  return quad.map(([x, y]) => {
    const dx = x - cx, dy = y - cy;
    return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
  });
}

/** Set the rotation to exactly `degrees`, keeping centre and size. */
export function setAngle(quad, degrees) {
  const f = frameOf(quad);
  const current = (Math.atan2(f.u[1], f.u[0]) * 180) / Math.PI;
  return rotateQuad(quad, degrees - current);
}

export function centreOf(quad) {
  return [
    quad.reduce((s, p) => s + p[0], 0) / quad.length,
    quad.reduce((s, p) => s + p[1], 0) / quad.length,
  ];
}

/** An upright w×h rectangle centred at (cx, cy). */
export function quadAt(cx, cy, w, h) {
  return [
    [cx - w / 2, cy - h / 2],
    [cx + w / 2, cy - h / 2],
    [cx + w / 2, cy + h / 2],
    [cx - w / 2, cy + h / 2],
  ];
}

/** Which corner (0–3) of the quad is within `radius` of the point, or -1. */
export function cornerNear(quad, point, radius) {
  let best = -1, bestD = radius;
  quad.forEach(([x, y], i) => {
    const d = Math.hypot(x - point[0], y - point[1]);
    if (d <= bestD) { best = i; bestD = d; }
  });
  return best;
}

/** True if the point lies inside the quad (convex, either winding). */
export function containsPoint(quad, [x, y]) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = quad[i];
    const [bx, by] = quad[(i + 1) % 4];
    const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
    if (cross === 0) continue;
    const s = cross > 0 ? 1 : -1;
    if (!sign) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/** Rebuild a detector-style item (bbox, angle, size) from an edited quad. */
export function itemWithQuad(item, quad, imageWidth, imageHeight) {
  const { id, blob: _b, bbox: _x, quad: _q, angle: _a, width: _w, height: _h, area: _ar, ...rest } = item;
  return { id, ...itemFromQuad(quad, imageWidth, imageHeight, { ...rest, edited: true }) };
}
