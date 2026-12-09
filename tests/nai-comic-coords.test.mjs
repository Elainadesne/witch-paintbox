import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { test } from 'node:test';
import {
  appendArtistToPrompt,
  extractCharacterCenter,
  isComicOrTextPrompt,
  prepareImagePrompt,
  scaleArtistForComic,
  stripComicConflictingNegative,
} from '../dist/image-prompt.js';
import { generateConfiguredImage, generateEditedImage } from '../dist/image-provider.js';
import { defaultImageSettings, validateImageSettings } from '../dist/image-settings.js';
import { crc32 } from '../dist/image-bytes.js';

// Provide an empty in-memory IndexedDB stub so anchor loading succeeds in Node when prompts include Chinese dialogue.
if (typeof globalThis.window === 'undefined') {
  globalThis.window = globalThis;
}
if (!globalThis.window.indexedDB) {
  const emptyDb = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const tx = {
        objectStore() {
          return {
            getAll() {
              const req = { result: [] };
              queueMicrotask(() => {
                req.onsuccess?.();
                tx.oncomplete?.();
              });
              return req;
            },
          };
        },
        oncomplete: null,
        onerror: null,
        onabort: null,
      };
      return tx;
    },
    close() {},
  };
  globalThis.window.indexedDB = {
    open() {
      const req = { result: emptyDb };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
}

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

test('extractCharacterCenter parses normalized coordinates and A1-E5 grid cells without breaking plain text', () => {
  assert.deepEqual(extractCharacterCenter('@(0.25, 0.75) 1girl, smiling'), {
    center: { x: 0.25, y: 0.75 },
    rest: '1girl, smiling',
  });
  assert.deepEqual(extractCharacterCenter('@(0.5,0.2), @albedo, waving'), {
    center: { x: 0.5, y: 0.2 },
    rest: '@albedo, waving',
  });
  assert.deepEqual(extractCharacterCenter('@(A1) 1boy, serious'), {
    center: { x: 0.1, y: 0.1 },
    rest: '1boy, serious',
  });
  assert.deepEqual(extractCharacterCenter('@(e5), 1girl, close-up'), {
    center: { x: 0.9, y: 0.9 },
    rest: '1girl, close-up',
  });
  // Out-of-range coordinate stays untouched
  assert.deepEqual(extractCharacterCenter('@(1.5, 0.2) 1girl'), {
    rest: '@(1.5, 0.2) 1girl',
  });
  // Anchor syntax is untouched
  assert.deepEqual(extractCharacterCenter('@asuna/maid, happy'), {
    rest: '@asuna/maid, happy',
  });
});

test('appendArtistToPrompt places artist tags before any trailing NAI Text: block', () => {
  assert.equal(
    appendArtistToPrompt('1girl, castle', 'artist:foo'),
    '1girl, castle, artist:foo',
  );
  assert.equal(
    appendArtistToPrompt('3-panel manga page, speech bubble\nText:\n你好！\n太棒了~', 'artist:foo'),
    '3-panel manga page, speech bubble, artist:foo\nText:\n你好！\n太棒了~',
  );
  assert.equal(
    appendArtistToPrompt('comic page, vertical text\r\nText: Hello world', '0.6::artist:foo::'),
    'comic page, vertical text, 0.6::artist:foo::\r\nText: Hello world',
  );
});

test('stripComicConflictingNegative and scaleArtistForComic handle weights cleanly without nesting ::', () => {
  assert.equal(isComicOrTextPrompt('1girl, park, sunny'), false);
  assert.equal(isComicOrTextPrompt('3-panel manga page, speech bubble'), true);
  assert.equal(isComicOrTextPrompt('3コマの日本漫画、セリフ'), true);
  assert.equal(isComicOrTextPrompt('1girl, holding sign\nText: OPEN'), true);

  const cleaned = stripComicConflictingNegative(
    'negative space, blank page, 3::text, english text, words, letters, sound effects, speech bubble::, logo, lowres, multiple views, {comic, bad quality}, 1.2::speech_bubble::, bad anatomy, halftone, screentone, captions, subtitles, bad hands, 4koma, 2koma',
  );
  assert.equal(cleaned, 'logo, lowres, {bad quality}, bad anatomy, subtitles, bad hands');

  assert.equal(scaleArtistForComic('artist:foo, artist:bar', 1), 'artist:foo, artist:bar');
  assert.equal(scaleArtistForComic('artist:foo, artist:bar', 0), '');
  assert.equal(scaleArtistForComic('artist:foo, artist:bar', 0.6), '0.6::artist:foo, artist:bar::');
  assert.equal(
    scaleArtistForComic('0.8::artist:foo::, 1.2::artist:bar::, masterpiece, best quality', 0.5),
    '0.4::artist:foo::, 0.6::artist:bar::, 0.5::masterpiece, best quality::',
  );
});

test('prepareImagePrompt protects ~ and | inside dialogue quotes and Text: blocks while preserving character coordinates', async () => {
  const scene = [
    '3-panel comic page, top two panels and bottom wide panel, speech bubble',
    'Text:',
    '好厉害~',
    '| @(0.25, 0.25) 1girl, smiling, speech bubble saying 「太棒了~」 ~ blurry',
    '| @(D2) 1boy, shocked, speech bubble saying "wait~ | what?" ~ extra fingers',
    '| @(0.5, 0.78) 2people, standing together',
  ].join('\n');

  const prepared = await prepareImagePrompt(
    scene,
    'lowres, multiple views, speech bubble, text, bad anatomy',
    'artist:alpha, artist:beta',
    22,
    { stripConflictingNegative: true, artistWeight: 0.6 },
  );

  assert.equal(
    prepared.positive,
    '3-panel comic page, top two panels and bottom wide panel, speech bubble, 0.6::artist:alpha, artist:beta::\nText:\n好厉害~',
  );
  assert.equal(prepared.negative, 'lowres, bad anatomy');
  assert.deepEqual(prepared.characters, [
    { positive: '1girl, smiling, speech bubble saying 「太棒了~」', negative: 'blurry', center: { x: 0.25, y: 0.25 } },
    { positive: '1boy, shocked, speech bubble saying "wait~ | what?"', negative: 'extra fingers', center: { x: 0.7, y: 0.3 } },
    { positive: '2people, standing together', negative: '', center: { x: 0.5, y: 0.78 } },
  ]);
});

test('generateConfiguredImage and generateEditedImage transmit use_coords and centers accurately to NAI V5', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(samplePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
  });

  const settings = {
    ...defaultImageSettings('novelai'),
    connection: { channel: 'custom', url: 'https://nai-mock.invalid/ai/generate-image', key: 'nai-test-key', appendSuffix: false },
    positive: 'artist:main_style',
    negative: 'lowres, multiple views, speech bubble, text, bad hands',
    comicStripConflictingNegative: true,
    comicArtistWeight: 0.5,
    parameters: { ...defaultImageSettings('novelai').parameters, model: 'nai-diffusion-5-full' },
  };

  // 1. Comic scene with coordinates -> use_coords: true, centers matched, artist scaled & before Text:, conflicts stripped
  const comicScene = '2-panel manga page, speech bubble\nText: 你好！\n| @(0.25, 0.3) 1girl, waving ~ bad eyes\n| @(0.75, 0.7) 1boy, nodding';
  const comicRes = await generateConfiguredImage(settings, comicScene, new AbortController().signal, undefined, settings.positive);
  assert.equal(calls.length, 1);
  const comicPayload = calls[0].body.parameters;
  assert.equal(comicPayload.use_coords, true);
  assert.equal(comicPayload.v4_prompt.use_coords, true);
  assert.equal(comicPayload.v4_prompt.caption.base_caption, '2-panel manga page, speech bubble, 0.5::artist:main_style::\nText: 你好！');
  assert.equal(comicPayload.negative_prompt, 'lowres, bad hands');
  assert.deepEqual(comicPayload.v4_prompt.caption.char_captions, [
    { char_caption: '1girl, waving', centers: [{ x: 0.25, y: 0.3 }] },
    { char_caption: '1boy, nodding', centers: [{ x: 0.75, y: 0.7 }] },
  ]);
  assert.deepEqual(comicPayload.v4_negative_prompt.caption.char_captions, [
    { char_caption: 'bad eyes', centers: [{ x: 0.25, y: 0.3 }] },
    { char_caption: '', centers: [{ x: 0.75, y: 0.7 }] },
  ]);
  assert.deepEqual(comicRes.characters[0].center, { x: 0.25, y: 0.3 });

  // 2. Plain single illustration without coordinates -> use_coords: false, full negative & full artist preserved
  await generateConfiguredImage(settings, '1girl, sunny meadow | 1girl, smiling', new AbortController().signal, undefined, settings.positive);
  assert.equal(calls.length, 2);
  const plainPayload = calls[1].body.parameters;
  assert.equal(plainPayload.use_coords, false);
  assert.equal(plainPayload.v4_prompt.use_coords, false);
  assert.equal(plainPayload.v4_prompt.caption.base_caption, '1girl, sunny meadow, artist:main_style');
  assert.equal(plainPayload.negative_prompt, 'lowres, multiple views, speech bubble, text, bad hands');
  assert.deepEqual(plainPayload.v4_prompt.caption.char_captions[0].centers, [{ x: 0.5, y: 0.5 }]);

  // 3. Edited regeneration preserves custom coordinates
  await generateEditedImage(settings, {
    positive: 'edited comic page',
    negative: 'lowres',
    characters: [{ positive: '1girl, laughing', negative: '', center: { x: 0.2, y: 0.8 } }],
  }, new AbortController().signal);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.parameters.use_coords, true);
  assert.deepEqual(calls[2].body.parameters.v4_prompt.caption.char_captions[0].centers, [{ x: 0.2, y: 0.8 }]);
});

test('validateImageSettings stays backward-compatible when legacy settings omit comic fields', () => {
  const legacy = { ...defaultImageSettings('novelai') };
  delete legacy.comicStripConflictingNegative;
  delete legacy.comicArtistWeight;
  const validated = validateImageSettings(legacy);
  assert.equal(validated.comicStripConflictingNegative, true);
  assert.equal(validated.comicArtistWeight, 1);
});
