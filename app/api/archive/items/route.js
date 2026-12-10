import { requireCaptureToken } from '@/lib/auth';
import { enforceRateLimit, bucketFor } from '@/lib/ratelimit';
import { parseLimit, parseOffset } from '@/lib/validate';
import { listItems, saveItem, bulkUpdate, bulkDelete, FACET_KEYS, SORTS } from '@/lib/archive/items';
import { badRequest, jsonOk, route } from '@/lib/http';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/**
 * POST /api/archive/items
 * Body: { image: <base64 png>, filename?, title?, category?, width?, height?,
 *         sourceScan?, scanIndex?, meta?, tags?, notes? }
 *
 * Store one cutout in the collection. The PNG goes to Supabase Storage, the
 * metadata to `collection_items`.
 */
export const POST = route('POST /api/archive/items', async (req) => {
  requireCaptureToken(req);
  await enforceRateLimit(bucketFor(req, 'archive:post'));

  let payload;
  try {
    payload = await req.json();
  } catch {
    throw badRequest('Request body must be valid JSON.', 'bad_json');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw badRequest('Request body must be a JSON object.', 'bad_payload');
  }
  const item = await saveItem(payload);
  return jsonOk({ item }, 201);
});

async function jsonBody(req) {
  let payload;
  try {
    payload = await req.json();
  } catch {
    throw badRequest('Request body must be valid JSON.', 'bad_json');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw badRequest('Request body must be a JSON object.', 'bad_payload');
  }
  return payload;
}

/**
 * GET /api/archive/items?limit=&offset=&sort=&q=&tag=&category=&sport=&brand=&team=&subject=&year=&set=&position=
 * sort: newest (default) | oldest | title | year | year-desc | player | brand
 */
export const GET = route('GET /api/archive/items', async (req) => {
  requireCaptureToken(req);
  const { searchParams } = new URL(req.url);
  const sort = searchParams.get('sort') || 'newest';
  if (!SORTS[sort]) throw badRequest(`Unknown sort "${sort}".`, 'bad_sort');
  const filters = {};
  for (const key of FACET_KEYS) {
    const v = searchParams.get(key);
    if (v) filters[key] = v;
  }
  const result = await listItems({
    limit: parseLimit(searchParams.get('limit'), { fallback: 60, max: 200 }),
    offset: parseOffset(searchParams.get('offset'), { max: 100000 }),
    sort,
    q: searchParams.get('q') || null,
    tag: searchParams.get('tag') || null,
    category: searchParams.get('category') || null,
    filters,
  });
  return jsonOk(result);
});

/** PATCH { ids: [...], title?, category?, notes?, tags?, addTags?, removeTags?, meta? } — bulk edit. */
export const PATCH = route('PATCH /api/archive/items', async (req) => {
  requireCaptureToken(req);
  await enforceRateLimit(bucketFor(req, 'archive:patch'));
  const { ids, ...patch } = await jsonBody(req);
  return jsonOk(await bulkUpdate(ids, patch));
});

/** DELETE { ids: [...] } — bulk delete (rows and files). */
export const DELETE = route('DELETE /api/archive/items', async (req) => {
  requireCaptureToken(req);
  await enforceRateLimit(bucketFor(req, 'archive:delete'));
  const { ids } = await jsonBody(req);
  return jsonOk(await bulkDelete(ids));
});
