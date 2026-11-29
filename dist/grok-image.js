import { fail, fetchOpenAIImageModels, imagesEditsForm, imagesEditsUrl, postImagesGeneration, validateOpenAIImageConnection } from './openai-image.js';
import { ratioToOpenAISize, validateGrokImageParameters } from './aspect-image.js';
export const GROK_OFFICIAL_ENDPOINT = 'https://api.x.ai/v1/images/generations';
export function validateGrokConnection(connection) {
    return validateOpenAIImageConnection(connection, GROK_OFFICIAL_ENDPOINT);
}
export function fetchGrokImageModels(connection, signal) {
    return fetchOpenAIImageModels(connection, signal, GROK_OFFICIAL_ENDPOINT);
}
/** xAI uses aspect_ratio + resolution; GPT-only `size` / `output_format` must never be sent natively. */
export function grokRequestBody(params, prompt) {
    if (params.protocol === 'openai') {
        return { model: params.model, prompt, n: 1, size: ratioToOpenAISize(params.aspectRatio), response_format: 'b64_json' };
    }
    const body = {
        model: params.model, prompt, n: 1, aspect_ratio: params.aspectRatio, resolution: params.resolution, response_format: 'b64_json',
    };
    // `quality` is documented only for grok-imagine-image-2.0; omit `auto` so older models are not rejected.
    if (params.quality !== 'auto')
        body.quality = params.quality;
    return body;
}
export async function generateGrokImage(connection, parameters, prompt, signal, onProgress, references = []) {
    signal.throwIfAborted();
    const configured = validateGrokConnection(connection);
    const params = validateGrokImageParameters(parameters, () => fail('Grok 这套参数没填对，核对下模型、比例和分辨率。', 'setup'));
    if (!params.model)
        fail('先填一个或者刷新拉取一个 Grok 生图模型名吧。', 'setup');
    if (typeof prompt !== 'string' || !prompt.trim())
        fail('正面提示词还是空的，写点东西再画。', 'setup');
    const body = grokRequestBody(params, prompt);
    let image;
    if (!references.length)
        image = await postImagesGeneration(configured, body, signal, onProgress);
    else if (params.protocol === 'openai')
        image = await postImagesGeneration(configured, imagesEditsForm(body, references), signal, onProgress, imagesEditsUrl(configured));
    else {
        // xAI's edits endpoint takes JSON with an images array of data URIs.
        const images = references.map(reference => ({ type: 'image_url', url: `data:${reference.mimeType};base64,${reference.base64}` }));
        image = await postImagesGeneration(configured, { ...body, images }, signal, onProgress, imagesEditsUrl(configured));
    }
    return { blob: image.blob, parameters: params, width: image.width, height: image.height };
}
