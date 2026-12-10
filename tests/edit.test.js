import test from 'node:test';
import assert from 'node:assert/strict';
import {
  frameOf,
  resizeCorner,
  moveQuad,
  rotateQuad,
  setAngle,
  quadAt,
  cornerNear,
  containsPoint,
  itemWithQuad,
} from '../lib/scan/edit.js';

const close = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
const closeQuad = (q, expected, tol = 1e-6) =>
  q.forEach((p, i) => { close(p[0], expected[i][0], tol); close(p[1], expected[i][1], tol); });

test('resizeCorner keeps the opposite corner and the angle', () => {
  const q = quadAt(100, 100, 60, 40); // 70..130 x 80..120
  closeQuad(resizeCorner(q, 2, [150, 130]), [[70, 80], [150, 80], [150, 130], [70, 130]]);
  closeQuad(resizeCorner(q, 0, [60, 70]), [[60, 70], [130, 70], [130, 120], [60, 120]]);
  // Rotated by 30°: dragging bottom-right outward along the frame keeps the frame.
  const r = rotateQuad(q, 30);
  const f = frameOf(r);
  const target = [r[2][0] + 10 * f.u[0], r[2][1] + 10 * f.u[1]];
  const out = resizeCorner(r, 2, target);
  close(frameOf(out).w, 70);
  close(frameOf(out).h, 40);
  closeQuad([out[0]], [r[0]]);
  close(Math.atan2(frameOf(out).u[1], frameOf(out).u[0]), Math.PI / 6);
  // Never collapses.
  const tiny = resizeCorner(q, 2, [0, 0], 8);
  close(frameOf(tiny).w, 8);
  close(frameOf(tiny).h, 8);
});

test('moveQuad, rotateQuad and setAngle', () => {
  const q = quadAt(50, 50, 20, 10);
  closeQuad(moveQuad(q, 5, -5), [[45, 40], [65, 40], [65, 50], [45, 50]]);
  const r = rotateQuad(q, 90);
  closeQuad(r, [[55, 40], [55, 60], [45, 60], [45, 40]]);
  const back = setAngle(r, 0);
  closeQuad(back, q);
  close(frameOf(setAngle(q, 15)).u[1], Math.sin((15 * Math.PI) / 180));
});

test('cornerNear and containsPoint', () => {
  const q = quadAt(50, 50, 20, 10);
  assert.equal(cornerNear(q, [41, 46], 3), 0);
  assert.equal(cornerNear(q, [59, 56], 3), 2);
  assert.equal(cornerNear(q, [50, 50], 3), -1);
  assert.ok(containsPoint(q, [50, 50]));
  assert.ok(!containsPoint(q, [70, 50]));
  assert.ok(containsPoint(rotateQuad(q, 45), [50, 50]));
});

test('itemWithQuad rebuilds bbox, size and angle and flags the edit', () => {
  const item = { id: 3, bbox: { x: 0, y: 0, width: 1, height: 1 }, quad: quadAt(5, 5, 2, 2), angle: 0, width: 2, height: 2, blob: { pixels: [1] } };
  const out = itemWithQuad(item, rotateQuad(quadAt(100, 100, 60, 40), 10), 1000, 1000);
  assert.equal(out.id, 3);
  assert.equal(out.edited, true);
  assert.equal(out.blob, undefined);
  close(out.width, 60, 1e-9);
  close(out.height, 40, 1e-9);
  close(out.angle, 10, 1e-9);
  assert.ok(out.bbox.x < 70 && out.bbox.width > 60);
});
