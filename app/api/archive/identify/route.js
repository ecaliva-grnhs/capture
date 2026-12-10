import { requireCaptureToken } from '@/lib/auth';
import { enforceRateLimit, bucketFor } from '@/lib/ratelimit';
import { identifyItem } from '@/lib/archive/identify';
import { getItem, readItemImage, updateItem } from '@/lib/archive/items';
import { itemFileName } from '@/lib/scan/extract';
import { badRequest, jsonOk, route } from '@/lib/http';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/**
 * POST /api/archive/identify
 * Body: { image: <base64 png/jpeg>, mediaType?, hint? }   — identify an unsaved cutout
 *   or: { id: <item id>, hint? }                            — identify a saved item and store the result
 *
 * Claude reads the item and returns what is printed on it (title, subject,
 * year, brand, set, number, team, position, transcribed text, condition).
 */
export const POST = route('POST /api/archive/identify', async (req) => {
  requireCaptureToken(req);
  await enforceRateLimit(bucketFor(req, 'archive:identify'));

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
    const meta = await identifyItem({ image, mediaType: 'image/png', hint });
    const merged = { ...(item.meta || {}), ...meta };
    const updated = await updateItem(item.id, {
      meta: merged,
      title: meta.title,
      category: meta.category,
      tags: meta.tags,
      // The download name follows the identification (Last-First_Year_Team_Brand);
      // the stored file keeps its path.
      filename: merged.subject || merged.title ? itemFileName(item.scan_index || 1, merged) : undefined,
    });
    return jsonOk({ meta, item: updated });
  }

  if (typeof payload?.image !== 'string' || !payload.image) {
    throw badRequest('Provide "image" (base64) or "id".', 'missing_image');
  }
  const meta = await identifyItem({ image: payload.image, mediaType: payload.mediaType, hint });
  return jsonOk({ meta });
});
