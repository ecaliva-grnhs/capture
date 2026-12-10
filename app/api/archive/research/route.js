import { requireCaptureToken } from '@/lib/auth';
import { enforceRateLimit, bucketFor } from '@/lib/ratelimit';
import { researchItem } from '@/lib/archive/research';
import { getItem, readItemImage, updateItem } from '@/lib/archive/items';
import { badRequest, jsonOk, route } from '@/lib/http';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/**
 * POST /api/archive/research
 * Body: { image?: <base64>, mediaType?, metadata?, hint? }   — research an unsaved cutout
 *   or: { id: <item id>, hint? }                              — research a saved item and store the result
 *
 * Claude plus web search: what the item is, origin, rarity, rough value,
 * with the sources it used.
 */
export const POST = route('POST /api/archive/research', async (req) => {
  requireCaptureToken(req);
  await enforceRateLimit(bucketFor(req, 'archive:research'));

  let payload;
  try {
    payload = await req.json();
  } catch {
    throw badRequest('Request body must be valid JSON.', 'bad_json');
  }
  const hint = typeof payload?.hint === 'string' ? payload.hint.slice(0, 2000) : undefined;

  if (typeof payload?.id === 'string') {
    const item = await getItem(payload.id);
    const image = await readItemImage(item);
    const research = await researchItem({ image, mediaType: 'image/png', metadata: item.meta, hint });
    const updated = await updateItem(item.id, { research });
    return jsonOk({ research, item: updated });
  }

  if (typeof payload?.image !== 'string' && !payload?.metadata) {
    throw badRequest('Provide "image" (base64), "metadata", or "id".', 'missing_input');
  }
  const research = await researchItem({
    image: payload.image,
    mediaType: payload.mediaType,
    metadata: payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : undefined,
    hint,
  });
  return jsonOk({ research });
});
