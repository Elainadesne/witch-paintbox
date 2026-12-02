import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { test } from 'node:test';
import {
  clampStrength, computeV45Resize, computeV5Bucket, defaultPreferSameOutfit,
  preciseReferenceCaption, preciseReferenceSupport, strengthToTrack, trackToStrength,
} from '../dist/precise-reference.js';
import { defaultImageParameters, generateImage } from '../dist/novelai.js';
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
const connection = { channel: 'custom', url: 'https://nai-mock.invalid/ai/generate-image', key: 'nai-test-key', appendSuffix: false };

test('preciseReferenceSupport reflects NovelAI V5, V4.5, V4, and V3 capabilities accurately', () => {
  for (const model of ['nai-diffusion-5-full', 'nai-diffusion-5-full-medium', 'nai-diffusion-5-curated']) {
    const support = preciseReferenceSupport(model);
    assert.equal(support.supported, true);
    assert.equal(support.mode, 'v5');
    assert.equal(support.outfitReferences, true);
    assert.equal(support.fidelity, false);
    assert.equal(support.strengthMax, 5);
    assert.equal(support.preprocess, 'bucket');
  }
  for (const model of ['nai-diffusion-4-5-full', 'nai-diffusion-4-5-curated']) {
    const support = preciseReferenceSupport(model);
    assert.equal(support.supported, true);
    assert.equal(support.mode, 'v4.5');
    assert.equal(support.outfitReferences, false);
    assert.equal(support.fidelity, true);
    assert.equal(support.strengthMax, 1);
    assert.equal(support.preprocess, 'resize');
  }
  for (const model of ['nai-diffusion-4-full', 'nai-diffusion-3']) {
    assert.equal(preciseReferenceSupport(model).supported, false);
  }
});

test('preciseReferenceCaption emits exact NovelAI wire captions for V5 and V4.5', () => {
  const v5 = preciseReferenceSupport('nai-diffusion-5-full');
  const v45 = preciseReferenceSupport('nai-diffusion-4-5-full');

  assert.equal(defaultPreferSameOutfit('character'), false);
  assert.equal(defaultPreferSameOutfit('character&style'), true);

  assert.equal(preciseReferenceCaption({ type: 'character', preferSameOutfit: false }, v5), 'character');
  assert.equal(preciseReferenceCaption({ type: 'character', preferSameOutfit: true }, v5), 'character_mainoutfit');
  assert.equal(preciseReferenceCaption({ type: 'character&style', preferSameOutfit: true }, v5), 'character&style');
  assert.equal(preciseReferenceCaption({ type: 'character&style', preferSameOutfit: false }, v5), 'character&style_anyoutfit');
  assert.equal(preciseReferenceCaption({ type: 'style', preferSameOutfit: false }, v5), 'style');
  assert.equal(preciseReferenceCaption({ type: 'costume', preferSameOutfit: false }, v5), 'costume');

  // V4.5 ignores Prefer same outfit variants and skips Outfit references
  assert.equal(preciseReferenceCaption({ type: 'character', preferSameOutfit: true }, v45), 'character');
  assert.equal(preciseReferenceCaption({ type: 'character&style', preferSameOutfit: false }, v45), 'character&style');
  assert.equal(preciseReferenceCaption({ type: 'costume', preferSameOutfit: false }, v45), null);
});

test('V5 Strength slider puts 1 at the midpoint (50%) and allows negative numeric values', () => {
  assert.equal(strengthToTrack(0, 5), 0);
  assert.equal(strengthToTrack(1, 5), 50);
  assert.equal(strengthToTrack(5, 5), 100);
  assert.equal(trackToStrength(0, 5), 0);
  assert.equal(trackToStrength(50, 5), 1);
  assert.equal(trackToStrength(100, 5), 5);
  assert.equal(trackToStrength(75, 5), 3);
  assert.equal(clampStrength(-1.25, 5), -1.25);
  assert.equal(clampStrength(-9, 5), -5);
  assert.equal(clampStrength(9, 5), 5);
});

test('V5 bucket center-crop and V4.5 black-pad resize match NovelAI official dimensions', () => {
  const exact = computeV5Bucket(832, 1216);
  assert.equal(exact.width, 832);
  assert.equal(exact.height, 1216);
  assert.equal(exact.unchanged, true);

  const square = computeV5Bucket(1000, 1000);
  assert.equal(square.width, 1024);
  assert.equal(square.height, 1024);
  assert.equal(square.unchanged, false);

  const wide = computeV5Bucket(1920, 1080);
  assert.equal(wide.width, 1344);
  assert.equal(wide.height, 768);

  const padPortrait = computeV45Resize(800, 1200);
  assert.equal(padPortrait.width, 1024);
  assert.equal(padPortrait.height, 1536);

  const padSquare = computeV45Resize(1000, 1000);
  assert.equal(padSquare.width, 1472);
  assert.equal(padSquare.height, 1472);
});

test('generateImage attaches exact director_reference_* payload on V5 and rejects V4.5 Vibe+Precise conflict', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), body: JSON.parse(options.body) });
    return new Response(samplePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
  });

  const precise = {
    images: ['BASE64_CHAR', 'BASE64_OUTFIT'],
    descriptions: ['character_mainoutfit', 'costume'],
    informationExtracted: [1, 1],
    strengths: [2.5, -0.5],
    secondaryStrengths: [0, 0],
    count: 2,
    skippedOutfits: 0,
  };

  await generateImage(
    connection,
    { ...defaultImageParameters(), model: 'nai-diffusion-5-full' },
    '1girl, solo',
    'lowres',
    new AbortController().signal,
    undefined,
    [],
    null,
    precise,
  );

  assert.equal(calls.length, 1);
  const sent = calls[0].body.parameters;
  assert.deepEqual(sent.director_reference_images, ['BASE64_CHAR', 'BASE64_OUTFIT']);
  assert.deepEqual(sent.director_reference_descriptions, [
    { caption: { base_caption: 'character_mainoutfit', char_captions: [] }, legacy_uc: false },
    { caption: { base_caption: 'costume', char_captions: [] }, legacy_uc: false },
  ]);
  assert.deepEqual(sent.director_reference_information_extracted, [1, 1]);
  assert.deepEqual(sent.director_reference_strength_values, [2.5, -0.5]);
  assert.deepEqual(sent.director_reference_secondary_strength_values, [0, 0]);

  // V4.5 must reject simultaneous Vibe Transfer + Precise Reference before making any network call
  const vibes = { images: ['VIBE_ENC'], strengths: [0.6], informationExtracted: [1], normalize: true, encoded: 0 };
  await assert.rejects(
    generateImage(
      connection,
      { ...defaultImageParameters(), model: 'nai-diffusion-4-5-full' },
      '1girl, solo',
      'lowres',
      new AbortController().signal,
      undefined,
      [],
      vibes,
      { ...precise, images: ['BASE64_CHAR'], descriptions: ['character'], informationExtracted: [1], strengths: [0.8], secondaryStrengths: [0.2], count: 1 },
    ),
    error => error.fault === 'setup',
  );
  assert.equal(calls.length, 1);
});
