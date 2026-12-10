import { baseRequest, getArchiveClient, imageSource, parseJsonText, textOf } from './client.js';

/**
 * Research — find out what an item *is* beyond what is printed on it.
 *
 * Claude gets the image, whatever identification we already have, and the
 * web search tool. It comes back with a short write-up plus structured facts
 * (what it is, when and where it was made, rarity, rough value range) and the
 * sources it used, so the owner can check them.
 */

export const RESEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: {
      type: 'string',
      description: 'Two to five sentences a collector would want to know about this item.',
    },
    identification: {
      type: 'string',
      description: 'Best full identification, e.g. "1953 Japanese menko baseball card, round type, ..."',
    },
    year: { type: ['integer', 'null'] },
    origin: { type: ['string', 'null'], description: 'Country / maker / series.' },
    rarity: { type: ['string', 'null'], description: 'Common, scarce, rare… with a short reason.' },
    value_estimate: {
      type: ['string', 'null'],
      description: 'Rough market range with currency and the condition it assumes, e.g. "$5-15 raw, ungraded".',
    },
    confidence: { type: 'number', description: '0-1 confidence in the identification.' },
    sources: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          url: { type: 'string' },
        },
        required: ['title', 'url'],
      },
      description: 'Web pages that support the findings. Empty if none were used.',
    },
  },
  required: ['summary', 'identification', 'year', 'origin', 'rarity', 'value_estimate', 'confidence', 'sources'],
};

const SYSTEM =
  'You research physical collectibles for a personal archive. Use web search to confirm what ' +
  'the item is, its origin and year, and what comparable copies sell for. Prefer primary and ' +
  'specialist sources (manufacturer checklists, auction records, collector databases). Be honest ' +
  'about uncertainty; never invent a sale price. Keep the summary tight.';

/**
 * @param {{ image?: string, mediaType?: string, metadata?: object, hint?: string }} input
 * @param {{ client?: any, model?: string, maxResumes?: number }} [deps]
 */
export async function researchItem({ image, mediaType, metadata, hint }, deps = {}) {
  const client = deps.client || getArchiveClient();
  const maxResumes = deps.maxResumes ?? 4;

  const content = [];
  if (image) content.push({ type: 'image', source: imageSource(image, mediaType) });
  const known = metadata && Object.keys(metadata).length
    ? '\n\nWhat we already read off the item:\n' + JSON.stringify(metadata, null, 2)
    : '';
  content.push({
    type: 'text',
    text:
      'Research this item: what exactly is it, where and when was it made, how scarce is it, ' +
      'and what do comparable copies sell for? Cite the pages you relied on.' +
      known +
      (hint ? `\n\nContext from the owner: ${hint}` : ''),
  });

  const request = {
    ...baseRequest(),
    ...(deps.model ? { model: deps.model } : {}),
    max_tokens: 8192,
    system: SYSTEM,
    tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: 6 }],
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: RESEARCH_SCHEMA },
    },
  };
  const messages = [{ role: 'user', content }];

  let message = await client.beta.messages.create({ ...request, messages });
  // A long server-tool turn can pause; send it back unchanged to resume.
  for (let i = 0; i < maxResumes && message.stop_reason === 'pause_turn'; i++) {
    messages.push({ role: 'assistant', content: message.content });
    message = await client.beta.messages.create({ ...request, messages });
  }
  if (message.stop_reason === 'pause_turn') throw new Error('research did not finish');
  if (message.stop_reason === 'refusal') {
    throw new Error('research refused: ' + (message.stop_details?.category || 'unknown'));
  }

  const result = normalizeResearch(parseJsonText(textOf(message)));
  // Also surface the pages the search tool actually returned, in case the
  // model cited fewer than it read.
  result.searched = searchedUrls(message);
  return result;
}

export function normalizeResearch(raw) {
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const sources = Array.isArray(raw?.sources)
    ? raw.sources
        .filter((s) => s && typeof s.url === 'string' && /^https?:\/\//i.test(s.url))
        .map((s) => ({ title: str(s.title) || s.url, url: s.url.trim() }))
        .slice(0, 12)
    : [];
  return {
    summary: str(raw?.summary) || '',
    identification: str(raw?.identification) || '',
    year: Number.isInteger(raw?.year) ? raw.year : null,
    origin: str(raw?.origin),
    rarity: str(raw?.rarity),
    value_estimate: str(raw?.value_estimate),
    confidence: typeof raw?.confidence === 'number' ? Math.min(1, Math.max(0, raw.confidence)) : null,
    sources,
    researched_at: new Date().toISOString(),
  };
}

/** URLs from web_search_tool_result blocks, de-duplicated. */
export function searchedUrls(message) {
  const urls = new Set();
  for (const block of message?.content || []) {
    if (block.type !== 'web_search_tool_result' || !Array.isArray(block.content)) continue;
    for (const r of block.content) if (r?.type === 'web_search_result' && r.url) urls.add(r.url);
  }
  return [...urls].slice(0, 20);
}
