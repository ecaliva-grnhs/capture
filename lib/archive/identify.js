import { baseRequest, getArchiveClient, imageSource, parseJsonText, textOf } from './client.js';

/**
 * Copy identification — read one cutout and extract what is printed on it.
 *
 * Structured output (JSON schema) gives us typed fields instead of prose. The
 * model is told to transcribe, not to guess: anything it cannot read on the
 * item itself is null, and `confidence` says how sure it is overall. Guessing
 * from general knowledge is the research step's job (lib/archive/research.js),
 * which can check the web.
 */

export const IDENTIFY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    category: {
      type: 'string',
      description:
        'What kind of item this is: "trading card", "photograph", "postcard", "ticket stub", ' +
        '"coin", "stamp", "sticker", "label", "document", or another short noun phrase.',
    },
    title: {
      type: 'string',
      description:
        'Short display name a collector would use, e.g. "1982 Topps Dave Collins". ' +
        'Built from what is visible; omit unknown parts rather than inventing them.',
    },
    subject: { type: ['string', 'null'], description: 'Person, player, character or subject depicted.' },
    year: { type: ['integer', 'null'], description: 'Year printed or copyrighted on the item, if visible.' },
    brand: { type: ['string', 'null'], description: 'Manufacturer / publisher, e.g. "Topps", "Fleer", "Classic".' },
    set: { type: ['string', 'null'], description: 'Product line or set name if printed, e.g. "Stadium Club".' },
    card_number: { type: ['string', 'null'], description: 'Card or item number as printed, if visible.' },
    team: { type: ['string', 'null'] },
    position: { type: ['string', 'null'], description: 'Position / role printed on the item, e.g. "Cornerback".' },
    sport: { type: ['string', 'null'], description: 'Sport or genre, e.g. "football", "baseball", "non-sport".' },
    text: {
      type: 'string',
      description: 'Every piece of legible printed text on the item, transcribed, separated by " | ".',
    },
    condition_notes: {
      type: ['string', 'null'],
      description:
        'Visible wear, damage, trimming, writing, paint, stickers, autographs or other alterations. Null if clean.',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: '3-8 short lowercase tags for browsing (sport, era, brand, subject, treatment…).',
    },
    confidence: {
      type: 'number',
      description: '0-1: how confident you are in title/year/brand taken together.',
    },
    notes: { type: ['string', 'null'], description: 'Anything else worth recording. Null if nothing.' },
  },
  required: [
    'category', 'title', 'subject', 'year', 'brand', 'set', 'card_number', 'team',
    'position', 'sport', 'text', 'condition_notes', 'tags', 'confidence', 'notes',
  ],
};

const SYSTEM =
  'You catalogue physical collectibles from scans for a personal archive. ' +
  'Read what is actually printed on the item: names, numbers, logos, copyright lines, set names. ' +
  'Fill a field only when the item itself supports it; otherwise use null. ' +
  'Do not infer a year or set from general knowledge unless a printed clue (copyright line, ' +
  'design, logo year) makes it clear — say so in notes when you do. ' +
  'The item may have been altered (painted over, beaded, drawn on): describe that in condition_notes ' +
  'and still identify the underlying item where possible.';

/**
 * @param {{ image: string, mediaType?: string, hint?: string }} input
 * @param {{ client?: any, model?: string }} [deps]
 */
export async function identifyItem({ image, mediaType, hint }, deps = {}) {
  const client = deps.client || getArchiveClient();
  const source = imageSource(image, mediaType);

  const content = [
    { type: 'image', source },
    {
      type: 'text',
      text:
        'Identify this item and transcribe its printed text.' +
        (hint ? `\n\nContext from the owner: ${hint}` : ''),
    },
  ];

  const message = await client.beta.messages.create({
    ...baseRequest(),
    ...(deps.model ? { model: deps.model } : {}),
    max_tokens: 4096,
    system: SYSTEM,
    output_config: {
      effort: 'medium',
      format: { type: 'json_schema', schema: IDENTIFY_SCHEMA },
    },
    messages: [{ role: 'user', content }],
  });

  if (message.stop_reason === 'refusal') {
    throw new Error('identification refused: ' + (message.stop_details?.category || 'unknown'));
  }
  return normalizeIdentification(parseJsonText(textOf(message)));
}

/** Coerce a structured-output object into the shape stored on an item. */
export function normalizeIdentification(raw) {
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const year = Number.isInteger(raw?.year) && raw.year > 1000 && raw.year < 3000 ? raw.year : null;
  const tags = Array.isArray(raw?.tags)
    ? [...new Set(raw.tags.filter((t) => typeof t === 'string').map((t) => t.trim().toLowerCase().replace(/^#+/, '').slice(0, 40)).filter(Boolean))].slice(0, 8)
    : [];
  const confidence = typeof raw?.confidence === 'number' ? Math.min(1, Math.max(0, raw.confidence)) : null;
  return {
    category: str(raw?.category) || 'item',
    title: str(raw?.title) || 'Untitled item',
    subject: str(raw?.subject),
    year,
    brand: str(raw?.brand),
    set: str(raw?.set),
    card_number: str(raw?.card_number),
    team: str(raw?.team),
    position: str(raw?.position),
    sport: str(raw?.sport),
    text: str(raw?.text) || '',
    condition_notes: str(raw?.condition_notes),
    tags,
    confidence,
    notes: str(raw?.notes),
  };
}
