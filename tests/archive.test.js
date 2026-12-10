import { test } from 'node:test';
import assert from 'node:assert/strict';

import { identifyItem, normalizeIdentification, IDENTIFY_SCHEMA } from '../lib/archive/identify.js';
import { researchItem, normalizeResearch, searchedUrls } from '../lib/archive/research.js';
import { imageSource, parseJsonText } from '../lib/archive/client.js';
import { decodePngPayload, tagList, safeName, countFacets, mergeBulkPatch, idList, filterText, listItems, SORTS } from '../lib/archive/items.js';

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

test('countFacets counts identification values, categories and tags', () => {
  const rows = [
    { category: 'card', tags: ['mlb', 'topps'], meta: { sport: 'Baseball', team: 'Yankees', year: 1987 } },
    { category: 'card', tags: ['mlb'], meta: { sport: 'Baseball', team: 'Twins', year: '1987' } },
    { category: 'photo', tags: null, meta: { sport: '', team: null } },
  ];
  const f = countFacets(rows);
  assert.deepEqual(f.sport, [{ value: 'Baseball', count: 2 }]);
  assert.deepEqual(f.year, [{ value: '1987', count: 2 }]);
  assert.deepEqual(f.team, [{ value: 'Twins', count: 1 }, { value: 'Yankees', count: 1 }]);
  assert.deepEqual(f.category, [{ value: 'card', count: 2 }, { value: 'photo', count: 1 }]);
  assert.deepEqual(f.tag, [{ value: 'mlb', count: 2 }, { value: 'topps', count: 1 }]);
  assert.deepEqual(f.brand, []);
});

test('mergeBulkPatch merges meta, adds/removes tags, and refuses empty patches', () => {
  const row = { title: 'Old', tags: ['a', 'b'], meta: { team: 'Twins', year: 1987 } };
  assert.deepEqual(mergeBulkPatch(row, { meta: { team: 'Yankees', year: '' , brand: ' Topps ' } }), {
    meta: { team: 'Yankees', brand: 'Topps' },
  });
  assert.deepEqual(mergeBulkPatch(row, { addTags: ['C', '#b'], removeTags: ['a'] }), { tags: ['b', 'c'] });
  assert.deepEqual(mergeBulkPatch(row, { tags: ['x'], addTags: ['y'] }), { tags: ['x', 'y'] });
  assert.equal(mergeBulkPatch(row, { meta: { title: 'New title' } }).title, 'New title');
  assert.throws(() => mergeBulkPatch(row, {}), /Nothing to update/);
  assert.throws(() => mergeBulkPatch(row, { meta: 'x' }), /must be an object/);
});

test('idList validates and dedupes, filterText strips query syntax', () => {
  const id = '123e4567-e89b-12d3-a456-426614174000';
  assert.deepEqual(idList([id, id]), [id]);
  assert.throws(() => idList([]), /non-empty/);
  assert.throws(() => idList(['nope']), /Invalid item id/);
  assert.equal(filterText('  New York (Yankees), "1987"  '), 'New York Yankees 1987');
  assert.equal(filterText(42), '');
});

test('listItems applies filters, search, sort and offset paging', async () => {
  const calls = [];
  const chain = {
    select: (f) => (calls.push(['select', f]), chain),
    contains: (c, v) => (calls.push(['contains', c, v]), chain),
    eq: (c, v) => (calls.push(['eq', c, v]), chain),
    or: (v) => (calls.push(['or', v]), chain),
    order: (c, o) => (calls.push(['order', c, o]), chain),
    range: (a, b) => (calls.push(['range', a, b]), chain),
    then: (resolve) => resolve({ data: [{ id: '1', storage_path: 'p' }], error: null }),
  };
  const supabase = {
    from: () => chain,
    storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'https://x/y' } }) }) },
  };
  const out = await listItems(
    { limit: 1, offset: 3, sort: 'year-desc', q: 'Rickey, (Henderson)', tag: 'mlb', filters: { team: "A's", bogus: 'x' } },
    { supabase }
  );
  assert.equal(out.items[0].image_url, 'https://x/y');
  assert.equal(out.nextOffset, 4);
  assert.ok(calls.some((c) => c[0] === 'contains' && c[2][0] === 'mlb'));
  assert.ok(calls.some((c) => c[0] === 'eq' && c[1] === 'meta->>team' && c[2] === 'A s'));
  assert.ok(!calls.some((c) => c[0] === 'eq' && c[1] === 'meta->>bogus'));
  const or = calls.find((c) => c[0] === 'or')[1];
  assert.ok(or.includes('title.ilike.*Rickey Henderson*') && !or.includes('('));
  assert.deepEqual(calls.find((c) => c[0] === 'order').slice(1), ['meta->>year', { ascending: false, nullsFirst: false }]);
  assert.deepEqual(calls.find((c) => c[0] === 'range').slice(1), [3, 3]);
  assert.ok(Object.keys(SORTS).includes('newest'));
});

test('safeName keeps the Last-First_Year_Team_Brand case and underscores', () => {
  assert.equal(safeName('Smith-Ozzie_1988_Cardinals_Topps.png', 'x'), 'Smith-Ozzie_1988_Cardinals_Topps.png');
  assert.equal(safeName('../etc/passwd', 'x'), 'etc-passwd.png');
  assert.equal(safeName('', 'item-1'), 'item-1.png');
});
