import { randomUUID } from 'node:crypto';
import { getSupabase } from '../supabase.js';
import { CONFIG } from '../env.js';
import { badRequest, notFound } from '../errors.js';

/**
 * Collection items: one row + one PNG in Supabase Storage per cutout.
 *
 * The bucket is private; the browser gets short-lived signed URLs from the
 * list/get responses, so the capture token stays the only credential.
 */

export const ITEM_FIELDS =
  'id, created_at, updated_at, title, category, filename, storage_path, width, height, ' +
  'source_scan, scan_index, meta, research, tags, notes';

const SIGNED_URL_TTL_SEC = 60 * 60;

/** Decode a base64 PNG (data: URL or bare) into a Buffer, enforcing the cap. */
export function decodePngPayload(image) {
  if (typeof image !== 'string' || !image.trim()) {
    throw badRequest('Field "image" (base64 PNG) is required.', 'missing_image');
  }
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/is.exec(image.trim());
  const b64 = (m ? m[2] : image).replace(/\s+/g, '');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw badRequest('Field "image" is not valid base64.', 'bad_image');
  if (buf.length > CONFIG.archiveMaxImageBytes()) {
    throw badRequest('Image exceeds the upload size limit.', 'image_too_large');
  }
  // PNG signature.
  const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (!isPng) throw badRequest('Only PNG images are stored.', 'not_png');
  return buf;
}

function safeName(name, fallback) {
  const base = String(name || '')
    .replace(/\.png$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${base || fallback}.png`;
}

/**
 * @param {{ image: string, filename?: string, title?: string, category?: string,
 *           width?: number, height?: number, sourceScan?: string, scanIndex?: number,
 *           meta?: object, tags?: string[], notes?: string }} input
 */
export async function saveItem(input, deps = {}) {
  const db = deps.supabase || getSupabase();
  const bucket = CONFIG.archiveBucket();
  const png = decodePngPayload(input.image);
  const id = randomUUID();
  const filename = safeName(input.filename, `item-${id.slice(0, 8)}`);
  const storagePath = `${id}/${filename}`;

  const { error: upErr } = await db.storage
    .from(bucket)
    .upload(storagePath, png, { contentType: 'image/png', upsert: false });
  if (upErr) throw upErr;

  const row = {
    id,
    title: str(input.title) || str(input.meta?.title) || filename.replace(/\.png$/, ''),
    category: str(input.category) || str(input.meta?.category) || 'item',
    filename,
    storage_path: storagePath,
    width: int(input.width),
    height: int(input.height),
    source_scan: str(input.sourceScan),
    scan_index: int(input.scanIndex),
    meta: isObject(input.meta) ? input.meta : {},
    tags: tagList(input.tags ?? input.meta?.tags),
    notes: str(input.notes),
  };

  const { data, error } = await db.from('collection_items').insert(row).select(ITEM_FIELDS).single();
  if (error) {
    // Don't leave an orphan file behind if the row failed.
    await db.storage.from(bucket).remove([storagePath]).catch(() => {});
    throw error;
  }
  return withUrl(db, bucket, data);
}

export async function listItems({ limit = 60, before = null, tag = null } = {}, deps = {}) {
  const db = deps.supabase || getSupabase();
  let query = db
    .from('collection_items')
    .select(ITEM_FIELDS)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (before) query = query.lt('created_at', before);
  if (tag) query = query.contains('tags', [tag]);
  const { data, error } = await query;
  if (error) throw error;
  const bucket = CONFIG.archiveBucket();
  const items = await Promise.all(data.map((row) => withUrl(db, bucket, row)));
  return {
    items,
    nextCursor: data.length === limit ? data[data.length - 1].created_at : null,
  };
}

export async function getItem(id, deps = {}) {
  const db = deps.supabase || getSupabase();
  const { data, error } = await db.from('collection_items').select(ITEM_FIELDS).eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw notFound('Item not found.');
  return withUrl(db, CONFIG.archiveBucket(), data);
}

/** Download the stored PNG as a base64 string (for identify/research by id). */
export async function readItemImage(row, deps = {}) {
  const db = deps.supabase || getSupabase();
  const { data, error } = await db.storage.from(CONFIG.archiveBucket()).download(row.storage_path);
  if (error) throw error;
  const buf = Buffer.from(await data.arrayBuffer());
  return buf.toString('base64');
}

export async function updateItem(id, patch, deps = {}) {
  const db = deps.supabase || getSupabase();
  const update = {};
  if (patch.title !== undefined) update.title = str(patch.title) || 'Untitled item';
  if (patch.category !== undefined) update.category = str(patch.category) || 'item';
  if (patch.notes !== undefined) update.notes = str(patch.notes);
  if (patch.tags !== undefined) update.tags = tagList(patch.tags);
  if (patch.meta !== undefined) {
    if (!isObject(patch.meta)) throw badRequest('Field "meta" must be an object.', 'bad_meta');
    update.meta = patch.meta;
  }
  if (patch.research !== undefined) {
    if (patch.research !== null && !isObject(patch.research)) {
      throw badRequest('Field "research" must be an object or null.', 'bad_research');
    }
    update.research = patch.research;
  }
  if (!Object.keys(update).length) throw badRequest('Nothing to update.', 'empty_patch');

  const { data, error } = await db
    .from('collection_items')
    .update(update)
    .eq('id', id)
    .select(ITEM_FIELDS)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw notFound('Item not found.');
  return withUrl(db, CONFIG.archiveBucket(), data);
}

export async function deleteItem(id, deps = {}) {
  const db = deps.supabase || getSupabase();
  const { data, error } = await db
    .from('collection_items')
    .delete()
    .eq('id', id)
    .select('id, storage_path')
    .maybeSingle();
  if (error) throw error;
  if (!data) throw notFound('Item not found.');
  const { error: rmErr } = await db.storage.from(CONFIG.archiveBucket()).remove([data.storage_path]);
  if (rmErr) console.error('[archive] orphaned file', data.storage_path, rmErr);
  return { id: data.id };
}

async function withUrl(db, bucket, row) {
  const { data } = await db.storage.from(bucket).createSignedUrl(row.storage_path, SIGNED_URL_TTL_SEC);
  return { ...row, image_url: data?.signedUrl || null };
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

export function tagList(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of tags) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim().toLowerCase().replace(/^#+/, '').slice(0, 40);
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out.slice(0, 12);
}
