import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { test } from 'node:test';
import { defaultSettings, readSettings } from '../dist/settings.js';
import { galleryPromptEditFromEntry, galleryPromptEquals, hasGalleryPromptContent } from '../dist/image-gallery.js';
import { generateEditedImage } from '../dist/image-provider.js';
import { defaultImageSettings, defaultAllImageSettings } from '../dist/image-settings.js';
import { defaultModelSettings, validateAllModelSettings } from '../dist/model-settings.js';
import { parseArchive } from '../dist/config-archive.js';
import { crc32 } from '../dist/image-bytes.js';

function png() {
  function chunk(name, bytes) {
    const type = Buffer.from(name), length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length); crc.writeUInt32BE(crc32(Buffer.concat([type, bytes])));
    return Buffer.concat([length, type, bytes, crc]);
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 255]))), chunk('IEND', Buffer.alloc(0))]);
}

const samplePng = png();

test('hideChatImageFrame defaults to false, reads persisted values, and validates in config archives', () => {
  assert.equal(defaultSettings().hideChatImageFrame, false);
  const context = { extensionSettings: { 'tavern-image-plugin': { hideChatImageFrame: true } }, saveSettingsDebounced() {} };
  assert.equal(readSettings(context).hideChatImageFrame, true);
  assert.equal(readSettings({ extensionSettings: {}, saveSettingsDebounced() {} }).hideChatImageFrame, false);

  const makeArchive = preferences => JSON.stringify({
    format: 'witch-paintbox-config',
    version: 2,
    kind: 'all',
    exportedAt: '2026-12-09T08:00:00.000Z',
    includesKeys: false,
    data: {
      preferences,
      image: defaultAllImageSettings(),
      model: validateAllModelSettings(defaultModelSettings()),
      anchors: [],
      worldbooks: [],
      sharedOutfits: [],
    },
  });
  const parsed = parseArchive(makeArchive({
    rememberPage: false, rememberPosition: true, lastPage: 'guide', position: null, hideChatImageFrame: true,
  }));
  assert.equal(parsed.data.preferences.hideChatImageFrame, true);

  const legacyParsed = parseArchive(makeArchive({
    rememberPage: false, rememberPosition: true, lastPage: 'guide', position: null,
  }));
  assert.equal(legacyParsed.data.preferences.hideChatImageFrame, false);

  assert.throws(() => parseArchive(makeArchive({
    rememberPage: false, rememberPosition: true, lastPage: 'guide', position: null, hideChatImageFrame: 'yes',
  })), /使用偏好里有个开关的值不对/);
});

test('gallery prompt helpers extract editable fields cleanly and detect edits', () => {
  const naiEntry = {
    id: 'img-1',
    markerKey: 'k1',
    blob: new Blob([samplePng], { type: 'image/png' }),
    createdAt: Date.now(),
    provider: 'novelai',
    seed: 42,
    parameters: defaultImageSettings('novelai').parameters,
    positive: '1girl, castle, artist:foo',
    negative: 'lowres, bad anatomy',
    characters: [{ positive: 'albedo, white_dress', negative: 'hat' }],
  };
  const extracted = galleryPromptEditFromEntry(naiEntry);
  assert.deepEqual(extracted, {
    positive: '1girl, castle, artist:foo',
    negative: 'lowres, bad anatomy',
    characters: [{ positive: 'albedo, white_dress', negative: 'hat' }],
  });
  // Modifying the extracted copy must not mutate the history entry
  extracted.characters[0].positive = 'albedo, black_dress';
  assert.equal(naiEntry.characters[0].positive, 'albedo, white_dress');
  assert.equal(galleryPromptEquals(extracted, galleryPromptEditFromEntry(naiEntry)), false);
  assert.equal(galleryPromptEquals(galleryPromptEditFromEntry(naiEntry), galleryPromptEditFromEntry(naiEntry)), true);

  const openaiEntry = {
    ...naiEntry,
    provider: 'openai',
    seed: undefined,
    parameters: defaultImageSettings('openai').openaiParameters,
    negative: 'ignored negative',
    characters: [],
  };
  assert.equal(galleryPromptEditFromEntry(openaiEntry).negative, '');

  assert.equal(hasGalleryPromptContent({ positive: '  ', negative: 'lowres', characters: [] }), false);
  assert.equal(hasGalleryPromptContent({ positive: '  ', negative: '', characters: [{ positive: '1girl', negative: '' }] }), true);
  assert.equal(hasGalleryPromptContent({ positive: '1girl', negative: '', characters: [] }), true);
});

test('generateEditedImage sends edited final prompts directly without re-appending artist tags or splitting delimiters', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(samplePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
  });

  const settings = {
    ...defaultImageSettings('novelai'),
    connection: { channel: 'custom', url: 'https://nai-mock.invalid/ai/generate-image', key: 'nai-test-key', appendSuffix: false },
    positive: 'artist:should_not_duplicate',
    negative: 'global_should_not_override',
    parameters: { ...defaultImageSettings('novelai').parameters, model: 'nai-diffusion-5-full' },
  };

  const edited = {
    positive: 'edited_scene, moonlit_hall | raw_bar_stays_literal',
    negative: 'edited_negative_only',
    characters: [
      { positive: 'albedo, smiling, white_gown', negative: 'wings_cut_off' },
      { positive: 'ainz, red_orb', negative: 'blurry' },
    ],
  };

  const result = await generateEditedImage(settings, edited, new AbortController().signal);
  assert.equal(calls.length, 1);
  const sent = calls[0].body;
  assert.equal(sent.input, edited.positive);
  assert.equal(sent.parameters.negative_prompt, edited.negative);
  assert.equal(sent.parameters.v4_prompt.caption.base_caption, edited.positive);
  assert.equal(sent.parameters.v4_negative_prompt.caption.base_caption, edited.negative);
  assert.deepEqual(
    sent.parameters.v4_prompt.caption.char_captions.map(item => item.char_caption),
    ['albedo, smiling, white_gown', 'ainz, red_orb'],
  );
  assert.deepEqual(
    sent.parameters.v4_negative_prompt.caption.char_captions.map(item => item.char_caption),
    ['wings_cut_off', 'blurry'],
  );
  assert.equal(result.positive, edited.positive);
  assert.equal(result.negative, edited.negative);
  assert.deepEqual(result.characters, edited.characters);
});
