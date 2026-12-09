import type { ImageSettings } from './image-settings.js';
import { prepareImagePrompt, type CharacterPrompt, type PreparedImagePrompt } from './image-prompt.js';
import { resolveStoredAnchorPromptFields } from './anchor-resolver.js';
import { prepareReferences, referenceImageLimit, referenceNote, type PreparedReference } from './reference-images.js';
import { generateImage, lockMediumEffort, type ImageParameters } from './novelai.js';
import { generateOpenAIImage, type OpenAIImageParameters } from './openai-image.js';
import { generateGeminiImage } from './gemini-image.js';
import { preparePreciseReferences } from './precise-reference.js';
import { loadVibes, prepareVibeReferences, vibeSupport } from './vibe-transfer.js';
import { generateGrokImage } from './grok-image.js';
import { geminiExpectedSize, grokExpectedSize, geminiRatioForSize, grokRatioForSize, type GeminiImageParameters, type GrokImageParameters } from './aspect-image.js';
import { imageProviderName, isNaturalLanguageProvider } from './image-settings.js';
import type { ImageGenerationProgress } from './image-queue.js';
import { withFault } from './pet-events.js';
import { isImageSizeModeSaving, loadModelSettings } from './model-settings.js';
import { imageSizeMode } from './image-size-mode.js';
import { imageSizeDimensions } from './image-size.js';
import type { ImageMarker } from './image-markers.js';

/** Resolve one marker before queuing; never overwrite the user's fallback dimensions. */
export function imageSettingsForMarker(settings: ImageSettings, marker: Pick<ImageMarker, 'size'>): ImageSettings {
  if (isImageSizeModeSaving()) throw withFault(new Error('画幅模式还在同步，等它存好再点出图吧。'), 'setup');
  if (!marker.size || imageSizeMode(loadModelSettings(settings.provider)) !== 'ai') return settings;
  if (settings.provider === 'gemini') {
    return { ...settings, geminiParameters: { ...settings.geminiParameters, aspectRatio: geminiRatioForSize(marker.size) } };
  }
  if (settings.provider === 'grok') {
    return { ...settings, grokParameters: { ...settings.grokParameters, aspectRatio: grokRatioForSize(marker.size) } };
  }
  const dimensions = imageSizeDimensions(marker.size);
  return settings.provider === 'openai'
    ? { ...settings, openaiParameters: { ...settings.openaiParameters, ...dimensions } }
    : { ...settings, parameters: { ...settings.parameters, ...dimensions } };
}

interface ImageResult {
  blob: Blob;
  positive: string;
  negative: string;
  characters: CharacterPrompt[];
  /** Which character pictures went along, and which did not fit; empty when none. */
  referenceNote?: string;
}

/** A natural-language prompt plus the character pictures resolved for it. */
export interface ReferencedPrompt extends PreparedImagePrompt {
  references?: readonly PreparedReference[];
  referenceNote?: string;
}

export type ConfiguredImageResult = ImageResult & (
  | { provider: 'novelai'; parameters: ImageParameters; seed: number }
  | { provider: 'openai'; parameters: OpenAIImageParameters; seed?: never }
  | { provider: 'gemini'; parameters: GeminiImageParameters & { width: number; height: number }; seed?: never }
  | { provider: 'grok'; parameters: GrokImageParameters & { width: number; height: number }; seed?: never }
);

/** Send already expanded fields without interpreting library text as source-protocol syntax. */
export async function generatePreparedImage(
  settings: ImageSettings,
  prompt: ReferencedPrompt,
  signal: AbortSignal,
  onProgress?: (progress: ImageGenerationProgress) => void,
): Promise<ConfiguredImageResult> {
  signal.throwIfAborted();
  const connection = { ...settings.connection };
  const references = prompt.references ?? [];
  const note = prompt.referenceNote ? { referenceNote: prompt.referenceNote } : {};
  if (settings.provider === 'openai') {
    const parameters = { ...settings.openaiParameters };
    if (prompt.negative.trim()) throw withFault(new Error('GPT 生图没有独立负面栏，先把这边配置里的负面词清空再画吧。'), 'setup');
    if (prompt.characters.length) throw withFault(new Error('GPT 用不了 NAI 那套角色分栏写法，直接把画面写进普通正面词就行。'), 'setup');
    const positive = prompt.positive;
    const result = await generateOpenAIImage(connection, parameters, positive, signal, onProgress, references);
    return { ...result, provider: 'openai', positive, negative: '', characters: [], ...note };
  }
  if (settings.provider === 'gemini' || settings.provider === 'grok') {
    const name = imageProviderName(settings.provider);
    if (prompt.negative.trim()) throw withFault(new Error(`${name} 生图没有独立负面栏，先把这边配置里的负面词清空再画吧。`), 'setup');
    if (prompt.characters.length) throw withFault(new Error(`${name} 用不了 NAI 那套角色分栏写法，直接把画面写进普通正面词就行。`), 'setup');
    const positive = prompt.positive;
    if (settings.provider === 'gemini') {
      const result = await generateGeminiImage(connection, { ...settings.geminiParameters }, positive, signal, onProgress, references);
      return { blob: result.blob, provider: 'gemini', parameters: { ...result.parameters, width: result.width, height: result.height }, positive, negative: '', characters: [], ...note };
    }
    const result = await generateGrokImage(connection, { ...settings.grokParameters }, positive, signal, onProgress, references);
    return { blob: result.blob, provider: 'grok', parameters: { ...result.parameters, width: result.width, height: result.height }, positive, negative: '', characters: [], ...note };
  }
  if (settings.provider && settings.provider !== 'novelai') throw withFault(new Error('当前选的这个生图服务还没接通呢。'), 'setup');
  const locked = lockMediumEffort({ ...settings.parameters },
    { positive: prompt.positive, negative: prompt.negative, characters: prompt.characters.map(character => ({ ...character })) });
  const parameters = locked.params;
  const prepared = locked.prompt;
  // Prepare Precise Reference first so a V4.5 Vibe/Precise conflict fails before any paid /ai/encode-vibe call.
  const precise = await preparePreciseReferences(parameters.model, signal);
  if (precise && vibeSupport(parameters.model) !== 'unavailable') {
    let hasEnabledVibe = false;
    try { hasEnabledVibe = (await loadVibes()).items.some(item => item.enabled); } catch { hasEnabledVibe = false; }
    if (hasEnabledVibe) {
      throw withFault(new Error('NAI V4.5 不支持同时开启精准参考和氛围参考，先去“高级功能”里关掉其中一边再画吧。'), 'setup');
    }
  }
  // Encode before queueing so a failed or paid encoding never holds the shared image queue.
  const vibes = precise ? null : await prepareVibeReferences(connection, parameters.model, signal);
  const result = await generateImage(connection, parameters, prepared.positive, prepared.negative, signal,
    progress => onProgress?.({ ...progress, columns: prepared.characters.length }), prepared.characters, vibes, precise);
  return { ...result, provider: 'novelai', parameters: { ...parameters, seed: result.seed }, ...prepared };
}

/** Freeze each click before asynchronous anchor loading and the shared request queue. */
export async function generateConfiguredImage(
  settings: ImageSettings,
  scene: string,
  signal: AbortSignal,
  onProgress?: (progress: ImageGenerationProgress) => void,
  artistPositive = '',
): Promise<ConfiguredImageResult> {
  signal.throwIfAborted();
  const snapshot = { ...settings, connection: { ...settings.connection },
    parameters: { ...settings.parameters }, openaiParameters: { ...settings.openaiParameters },
    geminiParameters: { ...settings.geminiParameters }, grokParameters: { ...settings.grokParameters } };
  let prompt: ReferencedPrompt;
  if (isNaturalLanguageProvider(snapshot.provider)) {
    const name = imageProviderName(snapshot.provider);
    if (snapshot.negative.trim()) throw withFault(new Error(`${name} 生图没有独立负面栏，先把负面词清空再画。`), 'setup');
    const model = snapshot.provider === 'openai' ? snapshot.openaiParameters.model
      : snapshot.provider === 'gemini' ? snapshot.geminiParameters.model : snapshot.grokParameters.model;
    // No NAI column parsing, weight conversion, or hidden instructions are added to a natural-language prompt.
    const expanded = await resolveStoredAnchorPromptFields(scene, { pictures: snapshot.referenceImages ? referenceImageLimit(snapshot.provider, model) : 0 });
    if (expanded.negative.trim()) {
      throw withFault(new Error(`${name} 不吃角色自己的负面词，把那个角色的负面栏清空，或者切回 NAI 来画。`), 'setup');
    }
    // Shrink before queueing so encoding never holds the shared image queue.
    const references = await prepareReferences(expanded.references, signal);
    prompt = { positive: [expanded.positive, artistPositive].filter(value => value.trim()).join(', '), negative: '', characters: [],
      references, referenceNote: referenceNote(references, expanded.skipped) };
  } else {
    const model = snapshot.parameters.model;
    const characterLimit = model === 'nai-diffusion-3' ? 0 : model.startsWith('nai-diffusion-5') ? 22 : 6;
    prompt = await prepareImagePrompt(scene, snapshot.negative, artistPositive, characterLimit, {
      stripConflictingNegative: snapshot.comicStripConflictingNegative,
      artistWeight: snapshot.comicArtistWeight,
    });
  }
  return generatePreparedImage(snapshot, prompt, signal, onProgress);
}

/** Re-render using user-edited final prompts, keeping natural-language character references when enabled. */
export async function generateEditedImage(
  settings: ImageSettings,
  prompt: PreparedImagePrompt,
  signal: AbortSignal,
  onProgress?: (progress: ImageGenerationProgress) => void,
  sceneForReferences = '',
): Promise<ConfiguredImageResult> {
  signal.throwIfAborted();
  const snapshot = { ...settings, connection: { ...settings.connection },
    parameters: { ...settings.parameters }, openaiParameters: { ...settings.openaiParameters },
    geminiParameters: { ...settings.geminiParameters }, grokParameters: { ...settings.grokParameters } };
  const edited: ReferencedPrompt = {
    positive: prompt.positive,
    negative: prompt.negative,
    characters: prompt.characters.map(character => ({
      positive: character.positive,
      negative: character.negative,
      ...(character.center ? { center: { ...character.center } } : {}),
    })),
  };
  if (isNaturalLanguageProvider(snapshot.provider) && snapshot.referenceImages && sceneForReferences.trim()) {
    const model = snapshot.provider === 'openai' ? snapshot.openaiParameters.model
      : snapshot.provider === 'gemini' ? snapshot.geminiParameters.model : snapshot.grokParameters.model;
    try {
      const expanded = await resolveStoredAnchorPromptFields(sceneForReferences, { pictures: referenceImageLimit(snapshot.provider, model) });
      if (expanded.references.length) {
        const references = await prepareReferences(expanded.references, signal);
        edited.references = references;
        edited.referenceNote = referenceNote(references, expanded.skipped);
      }
    } catch { /* Edited final prompts still proceed without failing on stale anchor tokens. */ }
  }
  return generatePreparedImage(snapshot, edited, signal, onProgress);
}

/** Expected canvas for placeholders and pet events; Gemini / Grok are estimated from ratio and tier. */
export function expectedImageSize(settings: ImageSettings): { width: number; height: number } {
  if (settings.provider === 'gemini') {
    const p = settings.geminiParameters;
    return geminiExpectedSize(p.model, p.aspectRatio, p.imageSize);
  }
  if (settings.provider === 'grok') return grokExpectedSize(settings.grokParameters.aspectRatio, settings.grokParameters.resolution);
  const { width, height } = settings.provider === 'openai' ? settings.openaiParameters : settings.parameters;
  return { width, height };
}
