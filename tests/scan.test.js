import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from './helpers/png.js';
import {
  segmentScan,
  convexHull,
  minAreaRect,
  applySizePrior,
  findUnit,
  dropNested,
} from '../lib/scan/segment.js';
import { extractItem, itemFileName, lastFirst, namePart } from '../lib/scan/extract.js';
import { zipStore, crc32 } from '../lib/scan/zip.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sheet = decodePng(fs.readFileSync(path.join(here, 'fixtures/card-sheet.png')));

test('segmentScan finds all nine cards on the sample sheet', () => {
  const { items, background } = segmentScan(sheet);
  assert.equal(items.length, 9, JSON.stringify(items.map((i) => i.bbox)));
  // The bed is light.
  assert.ok(background.every((c) => c > 200), `background ${background}`);
  // Three rows of three, in reading order.
  for (let i = 0; i < 9; i++) {
    const { bbox } = items[i];
    const row = Math.floor(i / 3), col = i % 3;
    assert.ok(bbox.x > col * 110 && bbox.x < col * 110 + 60, `item ${i + 1} x=${bbox.x}`);
    assert.ok(bbox.y > row * 160 - 10 && bbox.y < row * 160 + 20, `item ${i + 1} y=${bbox.y}`);
    // Trading-card proportions (~2.5 x 3.5), none merged, none fragmentary.
    assert.ok(bbox.width > 100 && bbox.width < 145, `item ${i + 1} width=${bbox.width}`);
    assert.ok(bbox.height > 140 && bbox.height < 170, `item ${i + 1} height=${bbox.height}`);
    assert.ok(Math.abs(items[i].angle) < 3, `item ${i + 1} angle=${items[i].angle}`);
  }
  // The scanner-lid line down the left edge must not be glued to card 1.
  assert.ok(items[0].bbox.x > 15, `card 1 starts at x=${items[0].bbox.x}`);
});

// Two sheets of white-bordered cards on a white bed: borders vanish into the
// bed, cards touch, and one sheet has an empty slot in its 3x3 layout.
const sheets = [
  { file: 'topps-sheet-2.png', count: 8, empty: [[61, 417]] },
  { file: 'topps-sheet-3.png', count: 7, empty: [[61, 417], [213, 417]] },
];
for (const { file, count, empty } of sheets) {
  test(`segmentScan finds all ${count} cards on ${file}`, () => {
    const image = decodePng(fs.readFileSync(path.join(here, 'fixtures', file)));
    const { items } = segmentScan(image);
    assert.equal(items.length, count, JSON.stringify(items.map((i) => i.bbox)));
    for (const item of items) {
      const { bbox } = item;
      assert.ok(bbox.width > 125 && bbox.width < 165, `width=${bbox.width}`);
      assert.ok(bbox.height > 185 && bbox.height < 225, `height=${bbox.height}`);
      assert.ok(Math.abs(item.angle) < 3, `angle=${item.angle}`);
      // Columns start near x = 61 / 213 / 365; nothing is cut from the gaps.
      assert.ok([61, 213, 365].some((x) => Math.abs(bbox.x - x) < 12), `x=${bbox.x}`);
      // No phantom card in an empty slot.
      for (const [ex, ey] of empty) {
        assert.ok(Math.abs(bbox.x - ex) > 12 || Math.abs(bbox.y - ey) > 30, `phantom at ${ex},${ey}`);
      }
    }
  });
}

test('gridSplit drops cells the item does not cover', () => {
  // An L of three unit cards detected as one 2x2 blob.
  const unitItem = (x, y, w, h) => ({
    bbox: { x, y, width: w, height: h }, width: w, height: h,
    quad: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], area: w * h, fill: 1, boxy: 1,
  });
  const items = [unitItem(0, 0, 100, 150), unitItem(300, 0, 100, 150), unitItem(500, 0, 100, 150),
    { ...unitItem(0, 200, 200, 300), boxy: 0.75 }];
  const coverage = (item, quad) => (quad[0][0] >= 100 && quad[0][1] >= 350 ? 0.02 : 0.97);
  const out = applySizePrior(items, 1000, 1000, { minCount: 3, coverage });
  assert.equal(out.length, 6, JSON.stringify(out.map((i) => i.bbox)));
  assert.ok(!out.some((i) => i.bbox.x === 100 && i.bbox.y === 350));
});

test('segmentScan ignores an empty bed and handles a lone tilted item', () => {
  const width = 200, height = 160;
  const blank = { width, height, data: new Uint8ClampedArray(width * height * 4).fill(245) };
  for (let i = 3; i < blank.data.length; i += 4) blank.data[i] = 255;
  assert.equal(segmentScan(blank).items.length, 0);

  // Paint a 60x40 rectangle rotated 10° in the middle.
  const img = { width, height, data: blank.data.slice() };
  const cx = 100, cy = 80, a = (10 * Math.PI) / 180;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      const u = dx * Math.cos(a) + dy * Math.sin(a);
      const v = -dx * Math.sin(a) + dy * Math.cos(a);
      if (Math.abs(u) <= 30 && Math.abs(v) <= 20) {
        const o = (y * width + x) * 4;
        img.data[o] = 30; img.data[o + 1] = 60; img.data[o + 2] = 120;
      }
    }
  }
  const { items } = segmentScan(img);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.ok(Math.abs(item.angle - 10) < 2, `angle ${item.angle}`);
  assert.ok(Math.abs(item.width - 60) < 4, `width ${item.width}`);
  assert.ok(Math.abs(item.height - 40) < 4, `height ${item.height}`);

  const cut = extractItem(img, item);
  assert.ok(Math.abs(cut.width - 60) <= 3 && Math.abs(cut.height - 40) <= 3, `${cut.width}x${cut.height}`);
  // Centre pixel is the painted colour, fully opaque.
  const mid = ((cut.height >> 1) * cut.width + (cut.width >> 1)) * 4;
  assert.deepEqual([...cut.data.slice(mid, mid + 4)], [30, 60, 120, 255]);
});

test('extractItem pads, rounds corners and caps size', () => {
  const { items } = segmentScan(sheet);
  const plain = extractItem(sheet, items[4]);
  const padded = extractItem(sheet, items[4], { pad: 5 });
  assert.equal(padded.width, plain.width + 10);
  assert.equal(padded.height, plain.height + 10);

  const rounded = extractItem(sheet, items[4], { cornerRadius: 10 });
  assert.equal(rounded.data[3], 0, 'corner pixel transparent');
  const mid = ((rounded.height >> 1) * rounded.width + (rounded.width >> 1)) * 4;
  assert.equal(rounded.data[mid + 3], 255, 'centre opaque');

  const small = extractItem(sheet, items[4], { maxSize: 50 });
  assert.ok(Math.max(small.width, small.height) <= 50);
});

test('itemFileName follows Last-First_Year_Team_Brand, falls back to title then index', () => {
  assert.equal(itemFileName(3), 'item-03.png');
  assert.equal(
    itemFileName(3, { subject: 'Ozzie Smith', year: 1988, team: 'Cardinals', brand: 'Topps' }),
    'Smith-Ozzie_1988_Cardinals_Topps.png'
  );
  assert.equal(
    itemFileName(1, { subject: 'Ken Griffey Jr.', year: '1989', team: 'Seattle Mariners', brand: 'Upper Deck' }),
    'Griffey-Ken-Jr_1989_Seattle-Mariners_Upper-Deck.png'
  );
  // Missing fields are skipped, not left as gaps; punctuation is dropped.
  assert.equal(itemFileName(1, { subject: "Paul O'Neill", brand: 'O-Pee-Chee' }), 'ONeill-Paul_O-Pee-Chee.png');
  assert.equal(itemFileName(1, { subject: 'Twins Leaders', year: 'c. 1987' }), 'Leaders-Twins_1987.png');
  // Title only (not a person): kept in order.
  assert.equal(itemFileName(2, { title: 'Eiffel Tower postcard' }), 'Eiffel-Tower-postcard.png');
  assert.equal(lastFirst('Ichiro'), 'Ichiro');
  assert.equal(lastFirst('Jean-Claude Van Damme'), 'Damme-Jean-Claude-Van');
  assert.equal(namePart('José Canseco'), 'Jose-Canseco');
});

test('minAreaRect recovers an axis-aligned and a rotated box', () => {
  const box = [[0, 0], [9, 0], [9, 4], [0, 4]];
  const r = minAreaRect(convexHull(box));
  assert.ok(Math.abs(r.width - 10) < 1e-6 && Math.abs(r.height - 5) < 1e-6);
  assert.equal(r.angle, 0);

  const a = Math.PI / 6;
  const rot = box.map(([x, y]) => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)]);
  const r2 = minAreaRect(convexHull(rot));
  assert.ok(Math.abs(r2.width - 10) < 1e-6 && Math.abs(r2.height - 5) < 1e-6);
  assert.ok(Math.abs(r2.angle - 30) < 1e-6, `angle ${r2.angle}`);
});

test('applySizePrior merges stacked fragments and splits flush pairs', () => {
  const unit = (x, y, w = 100, h = 140, extra = {}) => ({
    bbox: { x, y, width: w, height: h },
    quad: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
    angle: 0, width: w, height: h, area: w * h, fill: 1, boxy: 1, ...extra,
  });
  const items = [
    unit(0, 0), unit(120, 0), unit(240, 0),
    unit(0, 160, 100, 60), unit(0, 240, 100, 60), // one card in two halves
    unit(120, 160, 200, 140), // two cards flush
  ];
  const out = applySizePrior(items, 1000, 1000, { minCount: 3 });
  assert.equal(out.length, 6);
  const merged = out.find((i) => i.merged);
  assert.deepEqual(merged.bbox, { x: 0, y: 160, width: 100, height: 140 });
  const split = out.filter((i) => i.split);
  assert.equal(split.length, 2);
  assert.deepEqual(split.map((i) => i.bbox.x), [120, 220]);
});

test('applySizePrior ignores orientation and cuts 2x2 grids', () => {
  const box = (x, y, w, h) => ({
    bbox: { x, y, width: w, height: h },
    quad: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
    angle: 0, width: w, height: h, area: w * h, fill: 1, boxy: 1,
  });
  // Two portrait photos, one landscape, one 2x2 block of landscape photos.
  const items = [box(0, 0, 100, 150), box(120, 0, 100, 150), box(240, 0, 150, 100), box(0, 200, 310, 205)];
  const out = applySizePrior(items, 1000, 1000, { minCount: 3, tol: 0.15 });
  assert.equal(out.length, 7, JSON.stringify(out.map((i) => i.bbox)));
  const cut = out.filter((i) => i.split);
  assert.equal(cut.length, 4);
  assert.ok(cut.every((i) => Math.abs(i.width - 155) < 1 && Math.abs(i.height - 102.5) < 1));
});

test('applySizePrior falls back to the splitter for offset neighbours', () => {
  const box = (x, y, w, h) => ({
    bbox: { x, y, width: w, height: h },
    quad: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
    angle: 0, width: w, height: h, area: w * h, fill: 1, boxy: 1,
  });
  const items = [box(0, 0, 100, 150), box(120, 0, 100, 150), box(240, 0, 100, 150), box(0, 200, 190, 220)];
  let asked = null;
  const splitter = (item, unit, tol) => {
    asked = { item, unit, tol };
    return [box(0, 200, 100, 150), box(90, 270, 100, 150)];
  };
  const out = applySizePrior(items, 1000, 1000, { minCount: 3, splitter });
  assert.deepEqual(asked.unit, { short: 100, long: 150, count: 3 });
  assert.equal(out.length, 5);
  assert.equal(out.filter((i) => i.split).length, 2);
});

test('findUnit needs agreement and ignores orientation', () => {
  const dims = (w, h) => ({ width: w, height: h });
  assert.equal(findUnit([dims(100, 150), dims(300, 80), dims(50, 50)], 3, 0.15), null);
  assert.deepEqual(findUnit([dims(100, 150), dims(152, 98), dims(104, 146), dims(400, 400)], 3, 0.15), {
    short: 100, long: 150, count: 3,
  });
});

test('dropNested removes a box contained in another', () => {
  const big = { bbox: { x: 0, y: 0, width: 100, height: 100 } };
  const inner = { bbox: { x: 10, y: 10, width: 50, height: 50 } };
  const beside = { bbox: { x: 150, y: 0, width: 50, height: 50 } };
  assert.deepEqual(dropNested([big, inner, beside]), [big, beside]);
});

test('zipStore writes a valid stored archive', () => {
  const files = [
    { name: 'a.txt', data: new TextEncoder().encode('hello') },
    { name: 'dir/b.bin', data: new Uint8Array([1, 2, 3]) },
  ];
  const zip = zipStore(files, new Date(2024, 0, 2, 3, 4, 6));
  const view = new DataView(zip.buffer);
  assert.equal(view.getUint32(0, true), 0x04034b50, 'local header');
  assert.equal(view.getUint32(14, true), crc32(files[0].data), 'crc');
  assert.equal(view.getUint32(zip.length - 22, true), 0x06054b50, 'end record');
  assert.equal(view.getUint16(zip.length - 22 + 10, true), 2, 'entry count');
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
});
