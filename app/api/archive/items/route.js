import { requireCaptureToken } from '@/lib/auth';
import { enforceRateLimit, bucketFor } from '@/lib/ratelimit';
import { parseCursor, parseLimit } from '@/lib/validate';
import { listItems, saveItem } from '@/lib/archive/items';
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

/** GET /api/archive/items?limit=60&before=<iso>&tag=… */
export const GET = route('GET /api/archive/items', async (req) => {
  requireCaptureToken(req);
  const { searchParams } = new URL(req.url);
  const result = await listItems({
    limit: parseLimit(searchParams.get('limit'), { fallback: 60, max: 200 }),
    before: parseCursor(searchParams.get('before')),
    tag: searchParams.get('tag') || null,
  });
  return jsonOk(result);
});
