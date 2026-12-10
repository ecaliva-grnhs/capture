import Anthropic from '@anthropic-ai/sdk';
import { CONFIG, required } from '../env.js';

// Claude client for the archive features. Separate from lib/anthropic.js
// because the budgets differ: a capture must answer in seconds, whereas
// reading a scan or researching an item is allowed most of a function's
// lifetime.

let cached = null;

export function getArchiveClient() {
  if (!cached) {
    cached = new Anthropic({
      apiKey: required('ANTHROPIC_API_KEY'),
      timeout: CONFIG.archiveTimeoutMs(),
      maxRetries: 1,
    });
  }
  return cached;
}

/** Shared request pieces for Claude Opus 5.5 class models. */
export function baseRequest() {
  return {
    model: CONFIG.archiveModel(),
    // Server-side refusal fallback: if a safety classifier declines, the API
    // re-runs the request on a fallback model inside the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  };
}

/** The first text block of a response, or ''. */
export function textOf(message) {
  return (message?.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
}

/** Parse a structured-output response; tolerate a model that wrapped it in a fence. */
export function parseJsonText(text) {
  const trimmed = String(text || '').trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(unfenced);
}

/** Normalise a base64 image payload (data: URL or bare) into source parts. */
export function imageSource(image, mediaType = 'image/png') {
  let data = String(image || '').trim();
  let type = mediaType;
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/is.exec(data);
  if (m) {
    type = m[1].toLowerCase();
    data = m[2];
  }
  data = data.replace(/\s+/g, '');
  return { type: 'base64', media_type: type, data };
}
