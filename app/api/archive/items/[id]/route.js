import { requireCaptureToken } from '@/lib/auth';
import { enforceRateLimit, bucketFor } from '@/lib/ratelimit';
import { getItem, updateItem, deleteItem } from '@/lib/archive/items';
import { badRequest, jsonOk, route } from '@/lib/http';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function itemId(params) {
  const id = params?.id;
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    throw badRequest('Invalid item id.', 'bad_id');
  }
  return id;
}

export const GET = route('GET /api/archive/items/:id', async (req, { params }) => {
  requireCaptureToken(req);
  return jsonOk({ item: await getItem(itemId(await params)) });
});

/** PATCH { title?, category?, notes?, tags?, meta?, research? } */
export const PATCH = route('PATCH /api/archive/items/:id', async (req, { params }) => {
  requireCaptureToken(req);
  await enforceRateLimit(bucketFor(req, 'archive:patch'));
  const id = itemId(await params);
  let payload;
  try {
    payload = await req.json();
  } catch {
    throw badRequest('Request body must be valid JSON.', 'bad_json');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw badRequest('Request body must be a JSON object.', 'bad_payload');
  }
  return jsonOk({ item: await updateItem(id, payload) });
});

export const DELETE = route('DELETE /api/archive/items/:id', async (req, { params }) => {
  requireCaptureToken(req);
  await enforceRateLimit(bucketFor(req, 'archive:delete'));
  return jsonOk(await deleteItem(itemId(await params)));
});
