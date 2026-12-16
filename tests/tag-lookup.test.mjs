import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearTagLookupCache,
  extractCopyrightFromCharacterTag,
  listCopyrightCharacters,
  mergeAppearanceTags,
  normalizeTagSlug,
  searchTags,
  tagToSpaceForm,
  verifyTagOnNai,
} from '../dist/tag-lookup.js';
import { prepareImagePrompt } from '../dist/image-prompt.js';

function jsonResponse(payload, status = 200, contentType = 'application/json') {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': contentType } });
}

test('normalizeTagSlug, tagToSpaceForm, and extractCopyrightFromCharacterTag', () => {
  assert.equal(normalizeTagSlug('  priestess (goblin slayer!) '), 'priestess_(goblin_slayer!)');
  assert.equal(tagToSpaceForm('asuna_(bunny)_(blue_archive)'), 'asuna (bunny) (blue archive)');
  assert.equal(extractCopyrightFromCharacterTag('priestess_(goblin_slayer!)'), 'goblin_slayer!');
  assert.equal(extractCopyrightFromCharacterTag('asuna_(bunny)_(blue_archive)'), 'blue_archive');
  assert.equal(extractCopyrightFromCharacterTag('miku_(cosplay)'), undefined);
  assert.equal(extractCopyrightFromCharacterTag('goblin_slayer'), undefined);
});

test('mergeAppearanceTags appends deduplicated tags without mutating existing ones', () => {
  assert.deepEqual(
    mergeAppearanceTags('', ['priestess_(goblin_slayer!)', 'goblin_slayer!']),
    { text: 'priestess_(goblin_slayer!), goblin_slayer!', added: ['priestess_(goblin_slayer!)', 'goblin_slayer!'] },
  );
  assert.deepEqual(
    mergeAppearanceTags('1girl, Blonde Hair, Priestess (Goblin Slayer!)', ['priestess_(goblin_slayer!)', 'goblin_slayer!']),
    { text: '1girl, Blonde Hair, Priestess (Goblin Slayer!), goblin_slayer!', added: ['goblin_slayer!'] },
  );
  assert.deepEqual(
    mergeAppearanceTags('priestess_(goblin_slayer!),', ['priestess_(goblin_slayer!)', 'goblin_slayer!']),
    { text: 'priestess_(goblin_slayer!), goblin_slayer!', added: ['goblin_slayer!'] },
  );
  assert.deepEqual(
    mergeAppearanceTags('priestess_(goblin_slayer!), goblin_slayer!', ['priestess_(goblin_slayer!)', 'goblin_slayer!']),
    { text: 'priestess_(goblin_slayer!), goblin_slayer!', added: [] },
  );
});

test('searchTags resolves Chinese aliases via Danbooru and verifies top hits on NAI', async t => {
  clearTagLookupCache();
  const calls = [];
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; clearTagLookupCache(); });

  globalThis.fetch = async url => {
    const href = String(url);
    calls.push(href);
    if (href.startsWith('https://danbooru.donmai.us/autocomplete.json')) {
      return jsonResponse([
        {
          type: 'tag-word',
          label: 'priestess (goblin slayer!)',
          value: 'priestess_(goblin_slayer!)',
          category: 4,
          post_count: 1581,
          antecedent: '女神官(ゴブリンスレイヤー)',
        },
        {
          type: 'tag-word',
          label: 'goblin slayer!',
          value: 'goblin_slayer!',
          category: 3,
          post_count: 4200,
        },
      ]);
    }
    if (href.startsWith('https://image.novelai.net/ai/generate-image/suggest-tags')) {
      const parsed = new URL(href);
      assert.equal(parsed.searchParams.get('model'), 'nai-diffusion-5-full');
      const prompt = parsed.searchParams.get('prompt');
      if (prompt === 'priestess (goblin slayer!)') {
        return jsonResponse({ tags: [{ tag: 'priestess (goblin slayer!)', count: 10000, confidence: 0.99 }] }, 200, 'text/plain');
      }
      if (prompt === 'goblin slayer!') {
        return jsonResponse({ tags: [{ tag: 'goblin slayer!', count: 10000, confidence: 0.99 }] }, 200, 'text/plain');
      }
      return jsonResponse({ tags: [] }, 200, 'text/plain');
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const result = await searchTags('女神官', 'nai-diffusion-5-full');
  assert.deepEqual(result.warnings, []);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].tag, 'priestess_(goblin_slayer!)');
  assert.equal(result.items[0].category, 'character');
  assert.equal(result.items[0].copyrightTag, 'goblin_slayer!');
  assert.equal(result.items[0].matchedAlias, '女神官(ゴブリンスレイヤー)');
  assert.equal(result.items[0].danbooruCount, 1581);
  assert.equal(result.items[0].naiCount, 10000);
  assert.deepEqual(result.items[0].sources, ['danbooru', 'nai']);

  // Second call hits cache without extra network requests.
  const countBefore = calls.length;
  const cached = await searchTags('女神官', 'nai-diffusion-5-full');
  assert.equal(calls.length, countBefore);
  assert.equal(cached.items[0].tag, 'priestess_(goblin_slayer!)');
});

test('searchTags merges English dual sources and degrades cleanly when one source fails', async t => {
  clearTagLookupCache();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; clearTagLookupCache(); });

  globalThis.fetch = async url => {
    const href = String(url);
    if (href.startsWith('https://danbooru.donmai.us/autocomplete.json')) {
      return jsonResponse([
        { label: 'goblin slayer!', value: 'goblin_slayer!', category: 3, post_count: 4200 },
        { label: 'goblin slayer', value: 'goblin_slayer', category: 4, post_count: 1400 },
      ]);
    }
    if (href.startsWith('https://image.novelai.net/ai/generate-image/suggest-tags')) {
      return jsonResponse({
        tags: [
          { tag: 'goblin slayer', count: 8500 },
          { tag: 'guild girl (goblin slayer!)', count: 7917 },
        ],
      }, 200, 'text/plain');
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const merged = await searchTags('goblin slayer', 'nai-diffusion-5-full');
  assert.deepEqual(merged.warnings, []);
  const gsChar = merged.items.find(item => item.tag === 'goblin_slayer');
  assert.ok(gsChar);
  assert.equal(gsChar.danbooruCount, 1400);
  assert.equal(gsChar.naiCount, 8500);
  const guildGirl = merged.items.find(item => item.tag === 'guild_girl_(goblin_slayer!)');
  assert.ok(guildGirl);
  assert.equal(guildGirl.category, 'character');
  assert.equal(guildGirl.copyrightTag, 'goblin_slayer!');

  // Degrade when NAI returns 503; degraded result must not poison cache.
  clearTagLookupCache();
  let naiAttempts = 0;
  globalThis.fetch = async url => {
    const href = String(url);
    if (href.startsWith('https://danbooru.donmai.us/autocomplete.json')) {
      return jsonResponse([{ label: 'asuna (blue archive)', value: 'asuna_(blue_archive)', category: 4, post_count: 9000 }]);
    }
    naiAttempts++;
    return new Response('unavailable', { status: 503 });
  };

  const degraded = await searchTags('asuna', 'nai-diffusion-5-full');
  assert.equal(degraded.items.length, 1);
  assert.equal(degraded.items[0].tag, 'asuna_(blue_archive)');
  assert.equal(degraded.warnings.length, 1);
  await searchTags('asuna', 'nai-diffusion-5-full');
  assert.equal(naiAttempts, 2, 'degraded lookup should not be cached');
});

test('listCopyrightCharacters lists characters and verifyTagOnNai handles 0-count tags', async t => {
  clearTagLookupCache();
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; clearTagLookupCache(); });

  globalThis.fetch = async url => {
    const href = String(url);
    if (href.startsWith('https://danbooru.donmai.us/tags.json')) {
      const pattern = new URL(href).searchParams.get('search[name_matches]');
      if (pattern === '*_(goblin_slayer!)') {
        return jsonResponse([
          { name: 'priestess_(goblin_slayer!)', category: 4, post_count: 1581, is_deprecated: false },
          { name: 'fighter_(goblin_slayer!)', category: 4, post_count: 92, is_deprecated: false },
          { name: 'old_deprecated_(goblin_slayer!)', category: 4, post_count: 10, is_deprecated: true },
        ]);
      }
      return jsonResponse([
        { name: 'goblin_slayer', category: 4, post_count: 1400, is_deprecated: false },
      ]);
    }
    if (href.startsWith('https://image.novelai.net/ai/generate-image/suggest-tags')) {
      const prompt = new URL(href).searchParams.get('prompt');
      if (prompt === 'priestess (goblin slayer!)') {
        return jsonResponse({ tags: [{ tag: 'priestess (goblin slayer!)', count: 10000 }] }, 200, 'text/plain');
      }
      if (prompt === 'goblin slayer') {
        return jsonResponse({ tags: [{ tag: 'goblin slayer', count: 8200 }] }, 200, 'text/plain');
      }
      return jsonResponse({ tags: [] }, 200, 'text/plain');
    }
    throw new Error(`Unexpected URL: ${href}`);
  };

  const result = await listCopyrightCharacters('goblin_slayer!', 'nai-diffusion-5-full');
  assert.deepEqual(result.warnings, []);
  assert.equal(result.items.length, 3);
  const fighter = result.items.find(item => item.tag === 'fighter_(goblin_slayer!)');
  assert.ok(fighter);
  assert.equal(fighter.naiCount, 0);
  assert.equal(fighter.copyrightTag, 'goblin_slayer!');
  const protagonist = result.items.find(item => item.tag === 'goblin_slayer');
  assert.ok(protagonist);
  assert.equal(protagonist.copyrightTag, 'goblin_slayer!');
  assert.equal(protagonist.naiCount, 8200);

  const missing = await verifyTagOnNai('nonexistent_character_(demo)', 'nai-diffusion-5-full');
  assert.equal(missing, 0);
});

test('prepareImagePrompt keeps unclosed Chinese quote bounded to its line while preserving same-line quote protection', async () => {
  const sameLine = await prepareImagePrompt('scene, speech bubble, Text: 「left|right」 | 1girl, smile', '');
  assert.equal(sameLine.positive, 'scene, speech bubble, Text: 「left|right」');
  assert.equal(sameLine.characters.length, 1);
  assert.equal(sameLine.characters[0].positive, '1girl, smile');

  const unclosed = await prepareImagePrompt('scene, 「unclosed line\n| 1girl, smile', '');
  assert.equal(unclosed.positive, 'scene, 「unclosed line');
  assert.equal(unclosed.characters.length, 1);
  assert.equal(unclosed.characters[0].positive, '1girl, smile');
});
