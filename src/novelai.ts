import { ImageResponseError, readImageResponse, requireImageSupport } from './image-response.js';
import { queueImageGeneration, type ImageGenerationProgress } from './image-queue.js';
import { normalizeCharacterCenter, type CharacterPrompt } from './image-prompt.js';
import type { PetFault } from './pet-events.js';
import type { PreciseReferences } from './precise-reference.js';
import type { VibeReferences } from './vibe-transfer.js';

export type { ImageGenerationProgress } from './image-queue.js';

// Official model catalog: https://docs.novelai.net/en/image/models/
export const NAI_MODELS = [
  { value: 'nai-diffusion-5-full', label: 'NAI Diffusion V5 Full' },
  { value: 'nai-diffusion-5-full-medium', label: 'NAI Diffusion V5 Full · 性能版（Medium Effort）' },
  { value: 'nai-diffusion-5-curated', label: 'NAI Diffusion V5 Curated' },
  { value: 'nai-diffusion-4-5-full', label: 'NAI Diffusion V4.5 Full' },
  { value: 'nai-diffusion-4-5-curated', label: 'NAI Diffusion V4.5 Curated' },
  { value: 'nai-diffusion-4-full', label: 'NAI Diffusion V4 Full' },
  { value: 'nai-diffusion-4-curated-preview', label: 'NAI Diffusion V4 Curated' },
  { value: 'nai-diffusion-3', label: 'NAI Diffusion V3' },
] as const;

export const NAI_SAMPLERS = [
  { value: 'k_euler_ancestral', label: 'Euler Ancestral' },
  { value: 'k_euler', label: 'Euler' },
  { value: 'k_dpmpp_2m', label: 'DPM++ 2M' },
  { value: 'k_dpmpp_2m_sde', label: 'DPM++ 2M SDE' },
  { value: 'k_dpmpp_sde', label: 'DPM++ SDE' },
  { value: 'k_dpmpp_2s_ancestral', label: 'DPM++ 2S Ancestral' },
  { value: 'k_dpm_fast', label: 'DPM Fast' },
] as const;

export const NAI_SCHEDULES = [
  { value: 'karras', label: 'Karras' },
  { value: 'exponential', label: 'Exponential' },
  { value: 'polyexponential', label: 'Polyexponential' },
  { value: 'native', label: 'Native · V3' },
] as const;

export const NAI_SIZE_PRESETS = [
  { value: '832x1216', label: '竖图（832×1216）', width: 832, height: 1216 },
  { value: '1216x832', label: '横图（1216×832）', width: 1216, height: 832 },
  { value: '1024x1024', label: '方图（1024×1024）', width: 1024, height: 1024 },
  { value: '768x1344', label: '768×1344（高竖图）', width: 768, height: 1344 },
  { value: '1344x768', label: '1344×768（宽横图）', width: 1344, height: 768 },
  { value: '896x1152', label: '896×1152', width: 896, height: 1152 },
  { value: '1152x896', label: '1152×896', width: 1152, height: 896 },
] as const;

export interface ImageConnection {
  channel: 'official' | 'custom';
  url: string;
  key: string;
  appendSuffix: boolean;
}

export interface ImageParameters {
  model: string;
  width: number;
  height: number;
  steps: number;
  scale: number;
  sampler: string;
  seed: number;
  noiseSchedule: string;
  cfgRescale: number;
  sm: boolean;
  smDyn: boolean;
}

const OFFICIAL_ENDPOINT = 'https://image.novelai.net/ai/generate-image';
const GENERATION_TIMEOUT_MS = 300_000;

export function defaultImageParameters(): ImageParameters {
  return {
    model: 'nai-diffusion-5-full', width: 832, height: 1216,
    steps: 28, scale: 5, sampler: 'k_euler_ancestral', seed: -1,
    noiseSchedule: 'karras', cfgRescale: 0, sm: false, smDyn: false,
  };
}

/**
 * V5 Full "Medium" effort is a distilled model with locked settings (NovelAI web client, 2026-10-08):
 * 14 steps, Euler Ancestral, no CFG rescale, no custom Undesired Content — only the "heavy" preset.
 */
export const NAI_MEDIUM_EFFORT_MODEL = 'nai-diffusion-5-full-medium';
const NAI_V5_HEAVY_UC = 'lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page';

export function isNaiMediumEffort(model: string): boolean {
  return model === NAI_MEDIUM_EFFORT_MODEL;
}

/** Apply the locked settings so the request and the saved record match what was actually generated. */
export function lockMediumEffort<T extends { negative: string; characters: CharacterPrompt[] }>(
  params: ImageParameters, prompt: T,
): { params: ImageParameters; prompt: T } {
  if (!isNaiMediumEffort(params.model)) return { params, prompt };
  return {
    params: { ...params, steps: 14, sampler: 'k_euler_ancestral', cfgRescale: 0, noiseSchedule: 'karras' },
    prompt: { ...prompt, negative: NAI_V5_HEAVY_UC, characters: prompt.characters.map(character => ({ ...character, negative: '' })) },
  };
}

function fail(message: string, fault?: PetFault): never {
  throw new ImageResponseError(message, fault);
}

export function validateImageConnection(connection: ImageConnection): ImageConnection {
  if (!connection || !['official', 'custom'].includes(connection.channel)) fail('先选一下是用官方渠道还是自定义接口。', 'setup');
  const key = typeof connection.key === 'string' ? connection.key.trim().replace(/^Bearer\s+/i, '') : '';
  if (!key || /[^\x21-\x7e]/.test(key)) fail('API 密钥没填，或者里面夹了空格或非法字符。', 'setup');
  const url = typeof connection.url === 'string' ? connection.url.trim() : '';
  const { appendSuffix } = connection;
  if (connection.channel === 'official') return { channel: 'official', url, key, appendSuffix };
  let endpoint: URL;
  try {
    endpoint = new URL(url);
  } catch {
    return fail('自定义地址得写完整，把 https:// 或 http:// 带上。', 'setup');
  }
  if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) {
    fail('自定义地址只认 HTTP / HTTPS，不能在网址里塞账号、密码或 # 号片段。', 'setup');
  }
  if (appendSuffix) {
    const path = endpoint.pathname.replace(/\/+$/, '');
    endpoint.pathname = path.endsWith('/ai/generate-image') ? path : `${path}/ai/generate-image`;
  }
  return { channel: 'custom', url: appendSuffix ? endpoint.href : url, key, appendSuffix };
}

function validateParameters(params: ImageParameters): void {
  const within = (value: number, min: number, max: number, integer = false) =>
    Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));
  if (!NAI_MODELS.some(item => item.value === params.model)) fail('这个 NAI 模型认不出来，重新选一个支持的型号吧。', 'setup');
  if (![params.width, params.height].every(value => within(value, 64, 4096, true) && value % 64 === 0)) {
    fail('画幅宽高得在 64 到 4096 之间，而且要是 64 的倍数。', 'setup');
  }
  if (!within(params.steps, 1, 50, true)) fail('采样步数得填 1 到 50 之间的整数。', 'setup');
  if (!within(params.scale, 0, 100)) fail('提示词引导强度得填在 0 到 100 之间。', 'setup');
  if (!within(params.seed, -1, 4294967295, true)) fail('随机种子得在 -1 到 4294967295 之间（整数）。', 'setup');
  if (!within(params.cfgRescale, 0, 1)) fail('引导重缩放得填在 0 到 1 之间。', 'setup');
  if (!NAI_SAMPLERS.some(item => item.value === params.sampler)) fail('选的这个采样器认不出来，换一个支持的吧。', 'setup');
  if (!NAI_SCHEDULES.some(item => item.value === params.noiseSchedule)) fail('选的这个噪声调度认不出来，换一个支持的吧。', 'setup');
  if (typeof params.sm !== 'boolean' || typeof params.smDyn !== 'boolean') fail('SMEA 开关状态不对。', 'setup');
  if (params.model !== 'nai-diffusion-3' && (params.sm || params.smDyn)) fail('SMEA 和 SMEA DYN 只有 NAI V3 能开。', 'setup');
  if (params.smDyn && !params.sm) fail('要先把 SMEA 打开，才能再开 SMEA DYN。', 'setup');
  if (params.sampler !== 'k_dpm_fast') {
    if (params.model.startsWith('nai-diffusion-5') && params.noiseSchedule !== 'karras') {
      fail('NAI V5 只认 Karras 噪声调度，切一下就行。', 'setup');
    }
    if (params.model.startsWith('nai-diffusion-4') && params.noiseSchedule === 'native') {
      fail('V4 和 V4.5 这两个型号用不了 Native 噪声调度，换 Karras 或别的试试。', 'setup');
    }
  }
}

function abortError(): Error {
  const error = new ImageResponseError('本次生图已取消。');
  error.name = 'AbortError';
  return error;
}

function snapshotCharacters(characters: readonly CharacterPrompt[], model: string): CharacterPrompt[] {
  if (!Array.isArray(characters)) fail('角色分栏的格式不对，得传列表过来。', 'setup');
  if (characters.length && model === 'nai-diffusion-3') fail('NAI V3 用不了多人角色分栏，切到 V4、V4.5 或 V5 再画吧。', 'setup');
  const limit = model.startsWith('nai-diffusion-5') ? 22 : 6;
  if (characters.length > limit) fail(`这个模型一次最多拆 ${limit} 个角色分栏。`, 'setup');
  return Array.from(characters, (character, index) => {
    if (!character || typeof character !== 'object' || Array.isArray(character)
      || typeof character.positive !== 'string' || !character.positive.trim()
      || typeof character.negative !== 'string') {
      fail(`第 ${index + 1} 个角色栏没填对：正面词不能为空，负面词也得是文本。`, 'setup');
    }
    let center: CharacterPrompt['center'];
    if (character.center !== undefined) {
      center = normalizeCharacterCenter(character.center);
      if (!center) fail(`第 ${index + 1} 个角色栏的位置坐标得在 0 到 1 之间。`, 'setup');
    }
    return { positive: character.positive, negative: character.negative, ...(center ? { center } : {}) };
  });
}

/** Freeze each click before joining the shared queue; never repeat a billable request. */
export async function generateImage(
  connection: ImageConnection,
  params: ImageParameters,
  positive: string,
  negative: string,
  signal: AbortSignal,
  onProgress?: (progress: ImageGenerationProgress) => void,
  characters: readonly CharacterPrompt[] = [],
  vibes: VibeReferences | null = null,
  precise: PreciseReferences | null = null,
): Promise<{ blob: Blob; seed: number }> {
  if (signal.aborted) throw abortError();
  const configured = validateImageConnection(connection);
  params = { ...params };
  validateParameters(params);
  if (typeof positive !== 'string' || !positive.trim() || typeof negative !== 'string') {
    fail('正面提示词还没写呢，填点内容再画吧。', 'setup');
  }
  const characterSnapshot = snapshotCharacters(characters, params.model);
  requireImageSupport();
  const seed = params.seed === -1 ? crypto.getRandomValues(new Uint32Array(1))[0] : params.seed;
  const isV5 = params.model.startsWith('nai-diffusion-5');
  // Request schema: https://image.novelai.net/docs/doc.json
  // Keep the user's prompts intact; quality tags and negative presets are not inserted.
  const parameters: Record<string, unknown> = {
    params_version: isV5 ? 4 : 3,
    width: params.width, height: params.height, steps: params.steps,
    scale: params.scale, sampler: params.sampler, seed, n_samples: 1,
    negative_prompt: negative, qualityToggle: false, image_format: 'png',
    cfg_rescale: params.cfgRescale, dynamic_thresholding: false,
    skip_cfg_above_sigma: null, legacy: false, legacy_v3_extend: false,
    add_original_image: false, uncond_scale: 1, prefer_brownian: true,
    deliberate_euler_ancestral_bug: false,
    ...(isV5 ? { noise_schedule: 'karras', straight_alpha: true }
      : params.sampler !== 'k_dpm_fast' ? { noise_schedule: params.noiseSchedule } : {}),
    ...(params.model === 'nai-diffusion-3' ? { sm: params.sm, sm_dyn: params.smDyn } : {}),
  };
  if (isV5 || params.model.startsWith('nai-diffusion-4')) {
    const useCoords = characterSnapshot.some(character => character.center !== undefined);
    const centerOf = (character: CharacterPrompt) => character.center
      ? { x: character.center.x, y: character.center.y }
      : { x: 0.5, y: 0.5 };
    parameters.v4_prompt = {
      caption: {
        base_caption: positive,
        char_captions: characterSnapshot.map(character => ({
          char_caption: character.positive, centers: [centerOf(character)],
        })),
      },
      use_coords: useCoords, use_order: true,
    };
    parameters.v4_negative_prompt = {
      caption: {
        base_caption: negative,
        char_captions: characterSnapshot.map(character => ({
          char_caption: character.negative, centers: [centerOf(character)],
        })),
      },
      legacy_uc: false,
    };
    parameters.use_coords = useCoords;
    parameters.characterPrompts = characterSnapshot.map(character => ({
      prompt: character.positive, uc: character.negative, center: centerOf(character),
    }));
    parameters.reference_image_multiple = [];
    parameters.reference_information_extracted_multiple = [];
    parameters.reference_strength_multiple = [];
  }
  // Vibe Transfer: V4 / V4.5 send cached encodings, V3 sends raw pictures. V5 never reaches here.
  const hasVibes = Boolean(vibes && vibes.images.length && !isV5);
  const supportsPrecise = isV5 || params.model.startsWith('nai-diffusion-4-5');
  const hasPrecise = Boolean(precise && precise.images.length && supportsPrecise);
  if (hasVibes && hasPrecise) {
    fail('NAI 官方规定精准参考和氛围参考不能同时启用，请先在“高级功能”里关掉其中一边。', 'setup');
  }
  if (hasVibes && vibes) {
    parameters.reference_image_multiple = [...vibes.images];
    parameters.reference_information_extracted_multiple = [...vibes.informationExtracted];
    parameters.reference_strength_multiple = [...vibes.strengths];
    parameters.normalize_reference_strength_multiple = vibes.normalize;
  }
  // Precise Reference (V5 / V4.5): director_reference_* parallel arrays per NovelAI client schema.
  if (hasPrecise && precise) {
    parameters.director_reference_images = [...precise.images];
    parameters.director_reference_descriptions = precise.descriptions.map(base_caption => ({
      caption: { base_caption, char_captions: [] },
      legacy_uc: false,
    }));
    parameters.director_reference_information_extracted = [...precise.informationExtracted];
    parameters.director_reference_strength_values = [...precise.strengths];
    parameters.director_reference_secondary_strength_values = [...precise.secondaryStrengths];
  }
  const body = JSON.stringify({ input: positive, model: params.model, action: 'generate', parameters });
  return queueImageGeneration(() => requestImage(configured, body, seed, signal), signal, onProgress);
}

async function requestImage(
  configured: ImageConnection,
  body: string,
  seed: number,
  signal: AbortSignal,
): Promise<{ blob: Blob; seed: number }> {
  const controller = new AbortController();
  let interruption: Error | undefined;
  const interrupt = (error: Error) => {
    interruption ??= error;
    controller.abort();
  };
  const cancel = () => interrupt(abortError());
  const ensureActive = () => {
    if (interruption) throw interruption;
    if (signal.aborted) throw abortError();
  };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(
    () => interrupt(new ImageResponseError('等太久没等来出图，为免重复扣费已经停下了；先看看对面服务端有没有出完再说。', 'timeout')),
    GENERATION_TIMEOUT_MS,
  );
  try {
    ensureActive();
    const response = await fetch(configured.channel === 'official' ? OFFICIAL_ENDPOINT : configured.url, {
      method: 'POST', mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { Authorization: `Bearer ${configured.key}`, 'Content-Type': 'application/json', Accept: 'application/zip' },
      body,
      signal: controller.signal,
    });
    ensureActive();
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) fail('密钥不对、过期了，或者这个号没有生图权限。', 'auth');
      if (response.status === 402) fail('点卡/额度或者订阅不够啦，看一眼账号余额吧。', 'quota');
      if (response.status === 429) fail('请求太密被限流了，稍微歇两秒再自己点重试吧。', 'busy');
      fail(`没画成（HTTP ${response.status}），核对一下渠道地址和参数吧；为了省点数没帮你自动重试。`, 'unknown');
    }
    const blob = await readImageResponse(response, controller.signal, ensureActive);
    ensureActive();
    return { blob, seed };
  } catch (error) {
    if (interruption) throw interruption;
    if (error instanceof ImageResponseError) throw error;
    return fail('出图半路断了，看看网络或者是不是被浏览器跨域拦了；为了省点数没帮你自动重试。', 'network');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    controller.abort();
  }
}
