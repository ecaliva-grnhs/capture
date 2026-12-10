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

export function safeName(name, fallback) {
  const base = String(name || '')
    .replace(/\.png$/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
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

/** Identification fields the collection can be filtered and faceted on. */
export const FACET_KEYS = ['sport', 'brand', 'team', 'subject', 'year', 'set', 'position'];

/** Sort orders the list accepts: name → [column, ascending, nullsFirst]. */
export const SORTS = {
  newest: ['created_at', false],
  oldest: ['created_at', true],
  title: ['title', true],
  year: ['meta->>year', true],
  'year-desc': ['meta->>year', false],
  player: ['meta->>subject', true],
  brand: ['meta->>brand', true],
};

/**
 * Clean a filter value for a PostgREST filter string: keep it to plain text so
 * commas, parentheses and quotes can't change the query's shape.
 */
export const filterText = (v) =>
  typeof v === 'string' ? v.replace(/[,()"'\\*%]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '';

/**
 * @param {{ limit?: number, offset?: number, tag?: string|null, category?: string|null,
 *           q?: string|null, sort?: string, filters?: Record<string, string> }} options
 *   filters: exact matches on identification fields (FACET_KEYS)
 *   q:       case-insensitive substring over title, subject, team, brand, set, notes
 */
export async function listItems(options = {}, deps = {}) {
  const { limit = 60, offset = 0, tag = null, category = null, q = null, sort = 'newest', filters = {} } = options;
  const db = deps.supabase || getSupabase();
  const [column, ascending] = SORTS[sort] || SORTS.newest;
  let query = db.from('collection_items').select(ITEM_FIELDS);
  if (tag) query = query.contains('tags', [tag]);
  if (category) query = query.eq('category', filterText(category));
  for (const key of FACET_KEYS) {
    const value = filterText(filters[key]);
    if (value) query = query.eq(`meta->>${key}`, value);
  }
  const needle = filterText(q);
  if (needle) {
    const like = `ilike.*${needle}*`;
    query = query.or(
      ['title', 'notes', 'meta->>subject', 'meta->>team', 'meta->>brand', 'meta->>set', 'meta->>title']
        .map((col) => `${col}.${like}`)
        .join(',')
    );
  }
  query = query
    .order(column, { ascending, nullsFirst: false })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);
  const { data, error } = await query;
  if (error) throw error;
  const bucket = CONFIG.archiveBucket();
  const items = await Promise.all(data.map((row) => withUrl(db, bucket, row)));
  return {
    items,
    nextOffset: data.length === limit ? offset + limit : null,
  };
}

/**
 * Distinct values (with counts) for each identification field, plus
 * categories and tags, so the UI can offer filters that actually match
 * something. Computed in JS: a personal collection is small, and this
 * needs no schema change.
 */
export async function listFacets(deps = {}) {
  const db = deps.supabase || getSupabase();
  const { data, error } = await db.from('collection_items').select('category, tags, meta').limit(5000);
  if (error) throw error;
  return countFacets(data);
}

export function countFacets(rows) {
  const counts = Object.fromEntries([...FACET_KEYS, 'category', 'tag'].map((k) => [k, new Map()]));
  const bump = (key, value) => {
    const v = value == null ? '' : String(value).trim();
    if (!v) return;
    counts[key].set(v, (counts[key].get(v) || 0) + 1);
  };
  for (const row of rows) {
    bump('category', row.category);
    for (const t of row.tags || []) bump('tag', t);
    for (const key of FACET_KEYS) bump(key, row.meta?.[key]);
  }
  const out = {};
  for (const [key, map] of Object.entries(counts)) {
    out[key] = [...map.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  }
  return out;
}

/** The most ids one bulk call may touch. */
export const BULK_MAX = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function idList(ids) {
  if (!Array.isArray(ids) || !ids.length) throw badRequest('Field "ids" must be a non-empty array.', 'missing_ids');
  if (ids.length > BULK_MAX) throw badRequest(`At most ${BULK_MAX} ids per call.`, 'too_many_ids');
  const out = [...new Set(ids)];
  if (!out.every((id) => typeof id === 'string' && UUID_RE.test(id))) throw badRequest('Invalid item id.', 'bad_id');
  return out;
}

/**
 * Work out one row's update from a bulk patch:
 *   { title?, category?, notes?, tags?, addTags?, removeTags?, meta? }
 * `meta` is merged key by key (null or '' removes a key); the rest replace.
 */
export function mergeBulkPatch(row, patch) {
  const update = {};
  if (patch.title !== undefined) update.title = str(patch.title) || row.title;
  if (patch.category !== undefined) update.category = str(patch.category) || 'item';
  if (patch.notes !== undefined) update.notes = str(patch.notes);
  if (patch.tags !== undefined) update.tags = tagList(patch.tags);
  if (patch.addTags || patch.removeTags) {
    const remove = new Set(tagList(patch.removeTags));
    update.tags = tagList([...(update.tags ?? row.tags ?? []), ...(patch.addTags || [])]).filter((t) => !remove.has(t));
  }
  if (patch.meta !== undefined) {
    if (!isObject(patch.meta)) throw badRequest('Field "meta" must be an object.', 'bad_meta');
    const meta = { ...(isObject(row.meta) ? row.meta : {}) };
    for (const [key, value] of Object.entries(patch.meta)) {
      if (value === null || value === '') delete meta[key];
      else meta[key] = typeof value === 'string' ? value.trim() : value;
    }
    update.meta = meta;
    if (patch.title === undefined && typeof patch.meta.title === 'string' && patch.meta.title.trim()) {
      update.title = patch.meta.title.trim();
    }
  }
  if (!Object.keys(update).length) throw badRequest('Nothing to update.', 'empty_patch');
  return update;
}

export async function bulkUpdate(ids, patch, deps = {}) {
  const db = deps.supabase || getSupabase();
  const list = idList(ids);
  const { data: rows, error } = await db.from('collection_items').select(ITEM_FIELDS).in('id', list);
  if (error) throw error;
  const bucket = CONFIG.archiveBucket();
  const items = [];
  for (const row of rows) {
    const update = mergeBulkPatch(row, patch);
    const { data, error: upErr } = await db
      .from('collection_items')
      .update(update)
      .eq('id', row.id)
      .select(ITEM_FIELDS)
      .single();
    if (upErr) throw upErr;
    items.push(await withUrl(db, bucket, data));
  }
  return { items, updated: items.length };
}

export async function bulkDelete(ids, deps = {}) {
  const db = deps.supabase || getSupabase();
  const list = idList(ids);
  const { data, error } = await db.from('collection_items').delete().in('id', list).select('id, storage_path');
  if (error) throw error;
  if (data.length) {
    const { error: rmErr } = await db.storage.from(CONFIG.archiveBucket()).remove(data.map((r) => r.storage_path));
    if (rmErr) console.error('[archive] orphaned files', rmErr);
  }
  return { deleted: data.map((r) => r.id) };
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
  if (patch.filename !== undefined && str(patch.filename)) update.filename = safeName(patch.filename, 'item');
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
