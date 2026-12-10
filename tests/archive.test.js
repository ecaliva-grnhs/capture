import { test } from 'node:test';
import assert from 'node:assert/strict';

import { identifyItem, normalizeIdentification, IDENTIFY_SCHEMA } from '../lib/archive/identify.js';
import { researchItem, normalizeResearch, searchedUrls } from '../lib/archive/research.js';
import { imageSource, parseJsonText } from '../lib/archive/client.js';
import { decodePngPayload, tagList } from '../lib/archive/items.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

function fakeClient(responses) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        async create(params) {
          calls.push(params);
          const next = responses.shift();
          return typeof next === 'function' ? next(params) : next;
        },
      },
    },
  };
}

const jsonMessage = (obj, extra = {}) => ({
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: JSON.stringify(obj) }],
  ...extra,
});

test('identifyItem sends the image with a JSON schema and normalises the result', async () => {
  const client = fakeClient([
    jsonMessage({
      category: 'trading card', title: ' 1982 Topps Dave Collins ', subject: 'Dave Collins',
      year: 1982, brand: 'Topps', set: null, card_number: null, team: 'Reds', position: 'Outfield',
      sport: 'baseball', text: 'REDS | OUTFIELD | Dave Collins', condition_notes: 'painted',
      tags: ['Baseball', '#topps', 'baseball', '1980s'], confidence: 1.7, notes: '',
    }),
  ]);
  const meta = await identifyItem({ image: `data:image/png;base64,${PNG_B64}`, hint: 'from a 9-up sheet' }, { client });

  const [params] = client.calls;
  assert.equal(params.output_config.format.type, 'json_schema');
  assert.equal(params.output_config.format.schema, IDENTIFY_SCHEMA);
  assert.equal(params.messages[0].content[0].type, 'image');
  assert.equal(params.messages[0].content[0].source.media_type, 'image/png');
  assert.equal(params.messages[0].content[0].source.data, PNG_B64);
  assert.match(params.messages[0].content[1].text, /9-up sheet/);
  assert.equal(params.fallbacks, 'default');

  assert.equal(meta.title, '1982 Topps Dave Collins');
  assert.equal(meta.year, 1982);
  assert.deepEqual(meta.tags, ['baseball', 'topps', '1980s']);
  assert.equal(meta.confidence, 1);
  assert.equal(meta.set, null);
  assert.equal(meta.notes, null);
});

test('identifyItem surfaces a refusal instead of returning junk', async () => {
  const client = fakeClient([{ stop_reason: 'refusal', stop_details: { category: 'x' }, content: [] }]);
  await assert.rejects(identifyItem({ image: PNG_B64 }, { client }), /refused/);
});

test('normalizeIdentification tolerates garbage', () => {
  const meta = normalizeIdentification({ year: 'nineteen', tags: 'nope', confidence: -3 });
  assert.equal(meta.year, null);
  assert.deepEqual(meta.tags, []);
  assert.equal(meta.confidence, 0);
  assert.equal(meta.title, 'Untitled item');
  assert.equal(meta.category, 'item');
});

test('researchItem resumes paused turns and collects sources', async () => {
  const paused = {
    stop_reason: 'pause_turn',
    content: [
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'menko' } },
      {
        type: 'web_search_tool_result',
        tool_use_id: 'srvtoolu_1',
        content: [
          { type: 'web_search_result', url: 'https://example.com/menko', title: 'Menko' },
          { type: 'web_search_result', url: 'https://example.com/menko', title: 'Menko again' },
        ],
      },
    ],
  };
  const done = jsonMessage({
    summary: 'A menko card.', identification: '1953 Japanese menko baseball card', year: 1953,
    origin: 'Japan', rarity: 'scarce', value_estimate: '$20-40', confidence: 0.8,
    sources: [{ title: 'Menko', url: 'https://example.com/menko' }, { title: 'bad', url: 'javascript:alert(1)' }],
  }, { content: [
    ...paused.content,
    { type: 'text', text: JSON.stringify({
      summary: 'A menko card.', identification: '1953 Japanese menko baseball card', year: 1953,
      origin: 'Japan', rarity: 'scarce', value_estimate: '$20-40', confidence: 0.8,
      sources: [{ title: 'Menko', url: 'https://example.com/menko' }, { title: 'bad', url: 'javascript:alert(1)' }],
    }) },
  ] });
  const client = fakeClient([paused, done]);
  const research = await researchItem({ image: PNG_B64, metadata: { title: 'round card' } }, { client });

  assert.equal(client.calls.length, 2);
  // The paused response goes back unchanged as an assistant turn.
  assert.equal(client.calls[1].messages[1].role, 'assistant');
  assert.equal(client.calls[1].messages[1].content, paused.content);
  assert.equal(client.calls[0].tools[0].type, 'web_search_20260318');
  assert.match(client.calls[0].messages[0].content[1].text, /round card/);

  assert.equal(research.identification, '1953 Japanese menko baseball card');
  assert.deepEqual(research.sources, [{ title: 'Menko', url: 'https://example.com/menko' }]);
  assert.deepEqual(research.searched, ['https://example.com/menko']);
  assert.ok(research.researched_at);
});

test('researchItem gives up after too many pauses', async () => {
  const paused = { stop_reason: 'pause_turn', content: [] };
  const client = fakeClient([paused, paused, paused]);
  await assert.rejects(researchItem({ metadata: { title: 'x' } }, { client, maxResumes: 2 }), /did not finish/);
});

test('normalizeResearch / searchedUrls handle empty input', () => {
  assert.equal(normalizeResearch(null).summary, '');
  assert.deepEqual(searchedUrls({ content: [] }), []);
});

test('client helpers: imageSource and parseJsonText', () => {
  assert.deepEqual(imageSource(`data:image/jpeg;base64,${PNG_B64}`), {
    type: 'base64', media_type: 'image/jpeg', data: PNG_B64,
  });
  assert.equal(imageSource(PNG_B64).media_type, 'image/png');
  assert.deepEqual(parseJsonText('```json\n{"a":1}\n```'), { a: 1 });
});

test('decodePngPayload accepts PNG only, within the cap', () => {
  assert.equal(decodePngPayload(`data:image/png;base64,${PNG_B64}`).length, 70);
  assert.throws(() => decodePngPayload(''), /required/);
  assert.throws(() => decodePngPayload('aGVsbG8gd29ybGQgdGhpcyBpcyBub3QgYSBwbmc='), /PNG/);
  assert.deepEqual(tagList(['A', 'a', '#b', 3]), ['a', 'b']);
});
