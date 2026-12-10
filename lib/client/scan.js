'use client';

/**
 * Browser-side scan helpers: decode an uploaded scan to pixels, run the
 * detector, turn detected items into PNG blobs, and hand them to the user.
 */

import { segmentScan } from '@/lib/scan/segment';
import { extractItem, itemFileName } from '@/lib/scan/extract';
import { zipStore } from '@/lib/scan/zip';

/** Largest scan side we keep in memory; bigger uploads are downsampled. */
const MAX_SCAN_SIDE = 4000;

/** Decode an image File into { data, width, height } RGBA. */
export async function decodeScan(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SCAN_SIDE / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  const { data } = ctx.getImageData(0, 0, width, height);
  return { data, width, height, previewUrl: canvas.toDataURL('image/jpeg', 0.85) };
}

export function detectItems(image, options) {
  return segmentScan(image, options);
}

/** Render a cutout to a canvas and return { blob, width, height, dataUrl }. */
export async function renderCutout(image, item, options) {
  const cut = extractItem(image, item, options);
  const canvas = document.createElement('canvas');
  canvas.width = cut.width;
  canvas.height = cut.height;
  canvas.getContext('2d').putImageData(new ImageData(cut.data, cut.width, cut.height), 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return { blob, width: cut.width, height: cut.height, url: URL.createObjectURL(blob) };
}

/** A smaller JPEG for sending to Claude (vision doesn't need 600 dpi). */
export async function previewForModel(blob, maxSide = 1600) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  return canvas.toDataURL('image/jpeg', 0.88);
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

export async function downloadZip(cutouts, zipName = 'cutouts.zip') {
  const files = await Promise.all(
    cutouts.map(async (c) => ({ name: c.filename, data: new Uint8Array(await c.blob.arrayBuffer()) }))
  );
  downloadBlob(new Blob([zipStore(files)], { type: 'application/zip' }), zipName);
}

export { itemFileName };
