import { decodeImageBase64 } from './image-bytes.js';
import { queueImageGeneration, type ImageGenerationProgress } from './image-queue.js';
import type { ImageConnection } from './novelai.js';
import { readRasterImage } from './raster-image.js';
import {
  fail, imageBytes, imagesEditsForm, imagesEditsUrl, MAX_JSON_BYTES, object, postImagesGeneration, readJson, validateOpenAIImageConnection, withRequest,
} from './openai-image.js';
import type { PreparedReference } from './reference-images.js';
import { geminiFixedTier, ratioToOpenAISize, validateGeminiImageParameters, type GeminiImageParameters } from './aspect-image.js';

const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';

function cleanKey(connection: ImageConnection): string {
  const key = typeof connection.key === 'string' ? connection.key.trim().replace(/^Bearer\s+/i, '') : '';
  if (!key || /[^\x21-\x7e]/.test(key)) fail('API 密钥没填，或者里面夹了空格和非法字符。', 'setup');
  return key;
}

function customUrl(connection: ImageConnection): URL {
  let url: URL;
  try { url = new URL(connection.url.trim()); }
  catch { return fail('自定义地址得写完整，把 https:// 或 http:// 带上。', 'setup'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    fail('生图地址只认干净的 HTTP / HTTPS 网址，不能带账号密码、查询参数或 # 锚点。', 'setup');
  }
  return url;
}

function modelPath(model: string): string {
  const name = model.trim().replace(/^models\//, '');
  if (!/^[A-Za-z0-9._-]+$/.test(name)) fail('Gemini 模型名里只能放字母、数字、点、下划线和连字符。', 'setup');
  return name;
}

/** Resolve the request URL for one protocol; custom paths are kept when suffixing is off. */
export function geminiEndpoint(connection: ImageConnection, params: GeminiImageParameters): string {
  const official = connection.channel === 'official';
  if (params.protocol === 'interactions') {
    if (official) return `${GEMINI_ORIGIN}/v1beta/interactions`;
    const url = customUrl(connection);
    if (!connection.appendSuffix) return connection.url.trim();
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = /\/interactions$/.test(path) ? path : `${path.replace(/\/v1beta$/, '')}/v1beta/interactions`;
    return url.href;
  }
  const model = modelPath(params.model);
  if (official) return `${GEMINI_ORIGIN}/v1beta/models/${model}:generateContent`;
  const url = customUrl(connection);
  if (!connection.appendSuffix) return connection.url.trim();
  const path = url.pathname.replace(/\/+$/, '');
  if (/:generateContent$/.test(path)) return url.href;
  url.pathname = `${path.replace(/\/v1beta$/, '')}/v1beta/models/${model}:generateContent`;
  return url.href;
}

export function geminiRequestBody(params: GeminiImageParameters, prompt: string, references: readonly PreparedReference[] = []): Record<string, unknown> {
  const tier = geminiFixedTier(params.model);
  const size = tier === 'omit' ? undefined : tier ?? params.imageSize;
  if (params.protocol === 'interactions') {
    return {
      model: params.model.trim().replace(/^models\//, ''),
      input: [{ type: 'text', text: prompt }, ...references.map(reference => ({ type: 'image', data: reference.base64, mime_type: reference.mimeType }))],
      response_format: { type: 'image', aspect_ratio: params.aspectRatio, ...(size ? { image_size: size } : {}) },
    };
  }
  if (params.protocol === 'generateContent') {
    return {
      contents: [{ role: 'user', parts: [{ text: prompt }, ...references.map(reference => ({ inlineData: { mimeType: reference.mimeType, data: reference.base64 } }))] }],
      generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: params.aspectRatio, ...(size ? { imageSize: size } : {}) } },
    };
  }
  return { model: params.model, prompt, n: 1, size: ratioToOpenAISize(params.aspectRatio), aspect_ratio: params.aspectRatio, response_format: 'b64_json' };
}

function imageData(block: Record<string, unknown>): string | null {
  const inline = object(block.inlineData ?? block.inline_data);
  if (typeof inline.data === 'string' && inline.data) return inline.data;
  if (block.type === 'image' && typeof block.data === 'string' && block.data) return block.data;
  return null;
}

/** Interactions REST returns steps; SDK-style payloads expose output_image; legacy returns candidates. */
export function geminiImagePayload(payload: Record<string, unknown>): string | Record<string, unknown> {
  const convenience = object(payload.output_image);
  if (typeof convenience.data === 'string' && convenience.data) return convenience.data;
  const found: string[] = [];
  for (const list of [payload.steps, payload.outputs]) {
    if (!Array.isArray(list)) continue;
    for (const step of list.map(object)) {
      if (step.type !== undefined && step.type !== 'model_output') continue;
      const content = Array.isArray(step.content) ? step.content : [step];
      for (const block of content.map(object)) { const data = imageData(block); if (data) found.push(data); }
    }
  }
  const candidates = Array.isArray(payload.candidates) ? payload.candidates.map(object) : [];
  for (const candidate of candidates) {
    const parts = object(candidate.content).parts;
    if (Array.isArray(parts)) for (const part of parts.map(object)) { const data = imageData(part); if (data) found.push(data); }
  }
  if (found.length) return found[found.length - 1];
  if (Array.isArray(payload.data) && payload.data.length === 1) return object(payload.data[0]);
  const reason = typeof object(candidates[0]).finishReason === 'string' ? `（${object(candidates[0]).finishReason}）` : '';
  return fail(`Gemini 没吐出图片来${reason}，可能是撞到安全拦截了，或者这个模型本来就不能画图。`);
}

export async function generateGeminiImage(
  connection: ImageConnection,
  parameters: GeminiImageParameters,
  prompt: string,
  signal: AbortSignal,
  onProgress?: (progress: ImageGenerationProgress) => void,
  references: readonly PreparedReference[] = [],
): Promise<{ blob: Blob; parameters: GeminiImageParameters; width: number; height: number }> {
  signal.throwIfAborted();
  if (!connection || !['official', 'custom'].includes(connection.channel)) fail('先选一下用官方渠道还是自定义接口。', 'setup');
  const params = validateGeminiImageParameters(parameters, () => fail('Gemini 这套参数没填对，核对下协议、模型、比例和分辨率。', 'setup'));
  if (!params.model) fail('先填一个或者选好 Gemini 的生图模型名吧。', 'setup');
  if (typeof prompt !== 'string' || !prompt.trim()) fail('正面提示词还是空的，写点东西再画。', 'setup');
  if (params.protocol === 'openai') {
    if (connection.channel === 'official') fail('Google 官方接口不走 OpenAI 兼容格式出图，把协议换成 Interactions 或 generateContent 吧。', 'setup');
    const configured = validateOpenAIImageConnection(connection);
    const body = geminiRequestBody(params, prompt);
    const image = references.length
      ? await postImagesGeneration(configured, imagesEditsForm(body, references), signal, onProgress, imagesEditsUrl(configured))
      : await postImagesGeneration(configured, body, signal, onProgress);
    return { blob: image.blob, parameters: params, width: image.width, height: image.height };
  }
  const key = cleanKey(connection);
  const url = geminiEndpoint(connection, params);
  const headers: Record<string, string> = { 'x-goog-api-key': key, 'Content-Type': 'application/json', Accept: 'application/json' };
  // Relays usually accept a bearer token; Google's own endpoint only needs x-goog-api-key.
  if (connection.channel === 'custom') headers.Authorization = `Bearer ${key}`;
  const body = JSON.stringify(geminiRequestBody(params, prompt, references));
  return queueImageGeneration(() => withRequest(signal, 300_000, async requestSignal => {
    const response = await fetch(url, {
      method: 'POST', headers, body, signal: requestSignal, mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    });
    const payload = await readJson(response, MAX_JSON_BYTES, requestSignal);
    const found = geminiImagePayload(payload);
    const bytes = typeof found === 'string' ? await decodeImageBase64(found, requestSignal) : await imageBytes(found, requestSignal);
    const image = await readRasterImage(bytes, requestSignal);
    return { blob: image.blob, parameters: params, width: image.width, height: image.height };
  }), signal, onProgress);
}

/** Google lists models at /v1beta/models; keep only image-capable names. */
export async function fetchGeminiImageModels(connection: ImageConnection, params: GeminiImageParameters, signal: AbortSignal): Promise<string[]> {
  if (params.protocol === 'openai') {
    const { fetchOpenAIImageModels } = await import('./openai-image.js');
    return fetchOpenAIImageModels(connection, signal);
  }
  const key = cleanKey(connection);
  let url: URL;
  if (connection.channel === 'official') url = new URL(`${GEMINI_ORIGIN}/v1beta/models`);
  else {
    url = customUrl(connection);
    const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:interactions|models\/[^/]+:generateContent)$/, '').replace(/\/v1beta$/, '');
    url.pathname = `${path}/v1beta/models`;
  }
  url.searchParams.set('pageSize', '1000');
  const headers: Record<string, string> = { 'x-goog-api-key': key, Accept: 'application/json' };
  if (connection.channel === 'custom') headers.Authorization = `Bearer ${key}`;
  return withRequest(signal, 20_000, async requestSignal => {
    const response = await fetch(url.href, { headers, signal: requestSignal, mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' });
    const payload = await readJson(response, 8 * 1024 * 1024, requestSignal);
    const list = Array.isArray(payload.models) ? payload.models : Array.isArray(payload.data) ? payload.data : null;
    if (!list || list.length > 10_000) fail('模型列表格式不对（或者超过 10,000 个了），自己手填模型名吧。');
    const names = list.map(item => { const entry = object(item); return String(entry.name ?? entry.id ?? '').replace(/^models\//, ''); })
      .filter(name => /image|banana|imagen/i.test(name) && name.length <= 512 && !/[\x00-\x1f\x7f]/.test(name));
    return [...new Set(names)].sort((a, b) => a.localeCompare(b));
  });
}
