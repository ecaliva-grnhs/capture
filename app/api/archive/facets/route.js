import { requireCaptureToken } from '@/lib/auth';
import { listFacets } from '@/lib/archive/items';
import { jsonOk, route } from '@/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/archive/facets → { sport: [{value,count}], brand, team, subject, year, set, position, category, tag } */
export const GET = route('GET /api/archive/facets', async (req) => {
  requireCaptureToken(req);
  return jsonOk({ facets: await listFacets() });
});
