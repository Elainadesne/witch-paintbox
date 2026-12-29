import { isTauriHost } from './host-storage.js';
import { isModelApiFormat } from './model-types.js';
import { isSifangEnvironment } from './sifang-host.js';
class ModelApiError extends Error {
    fault;
    malformedFunctionCall;
    constructor(message, fault = 'format', malformedFunctionCall = false) {
        super(message);
        this.fault = fault;
        this.malformedFunctionCall = malformedFunctionCall;
    }
}
const MALFORMED_FUNCTION_CALL_ERROR = '模型返回了 MALFORMED_FUNCTION_CALL（工具调用参数格式被上游拦截）。请重试一次，或将请求方式临时切换为“流式 / 假流兼容”。';
function isMalformedFunctionCallText(value) {
    return typeof value === 'string' && /malformed_function_call/i.test(value);
}
function hasMalformedFunctionCall(payload) {
    const err = record(payload.error);
    return isMalformedFunctionCallText(first(payload.choices).finish_reason)
        || isMalformedFunctionCallText(first(payload.candidates).finishReason)
        || isMalformedFunctionCallText(payload.finish_reason)
        || isMalformedFunctionCallText(payload.finishReason)
        || isMalformedFunctionCallText(err.message)
        || isMalformedFunctionCallText(err.code)
        || isMalformedFunctionCallText(err.type);
}
const statusFault = (status) => status === 401 || status === 403 ? 'auth' : status === 402 ? 'quota' : status === 429 ? 'busy' : 'unknown';
const responseLimit = 8 * 1024 * 1024;
const ANTHROPIC_VERSION = '2023-06-01';
const GEMINI_OFFICIAL_HOST = 'generativelanguage.googleapis.com';
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
const first = (value) => Array.isArray(value) ? record(value[0]) : {};
function isTauriRuntime() {
    if (isTauriHost())
        return true;
    const host = globalThis;
    return Boolean(host.__TAURITAVERN__) || host.__TAURI_RUNNING__ === true;
}
function normalizeApiKey(key) {
    const normalized = key.trim().replace(/^Bearer\s+/i, '');
    if (/[^\x21-\x7e]/.test(normalized))
        throw new ModelApiError('API 密钥里好像夹了空格或奇怪的字符。', 'setup');
    return normalized;
}
/** Normalize the user's endpoint URL according to the selected API format (matching TauriTavern's rules). */
export function customEndpointUrl(address, format = 'openai_compat') {
    let url;
    try {
        url = new URL(address.trim());
    }
    catch {
        throw new ModelApiError('先把 API 地址填完整吧。', 'setup');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
        throw new ModelApiError('API 地址只认干净的 HTTP / HTTPS 网址，别带账号密码、查询参数或 # 锚点。', 'setup');
    }
    const stripped = url.pathname.replace(/\/+$/, '');
    if (format === 'gemini_generate_content' || format === 'gemini_interactions') {
        const cleaned = format === 'gemini_generate_content'
            ? stripped.replace(/\/(?:models\/[^/]+:(?:stream)?generateContent|models)$/, '')
            : stripped.replace(/\/(?:interactions|models)$/, '');
        url.pathname = /\/v1(?:beta)?$/.test(cleaned) ? cleaned : `${cleaned}/v1beta`;
        return url.href.replace(/\/$/, '');
    }
    const suffix = format === 'openai_responses'
        ? /\/(?:responses|models)$/
        : format === 'claude_messages'
            ? /\/(?:messages|models)$/
            : /\/(?:chat\/completions|models)$/;
    const path = stripped.replace(suffix, '');
    url.pathname = path || '/v1';
    return url.href.replace(/\/$/, '');
}
function customBackendConnection(settings) {
    const format = settings.apiFormat ?? 'openai_compat';
    const normalized = normalizeApiKey(settings.key);
    const baseUrl = customEndpointUrl(settings.url, format);
    if (format === 'openai_compat') {
        return {
            chat_completion_source: 'custom',
            custom_url: baseUrl,
            // The backend merges these after its saved CUSTOM credential. An empty value
            // also prevents falling back to another connection's stored API key.
            custom_include_headers: JSON.stringify({ Authorization: normalized ? `Bearer ${normalized}` : '' }),
            custom_prompt_post_processing: 'none',
        };
    }
    // TauriTavern resolves ChatCompletionSource::Custom with empty custom_url + non-empty reverse_proxy
    // directly to base_url = reverse_proxy and api_key = proxy_password, never touching TT's saved CUSTOM secret.
    return {
        chat_completion_source: 'custom',
        custom_api_format: format,
        custom_url: '',
        reverse_proxy: baseUrl,
        proxy_password: normalized,
        custom_prompt_post_processing: 'none',
        ...(format === 'claude_messages' ? { use_sysprompt: true } : {}),
    };
}
function tavernContext() {
    const root = globalThis;
    return record(root.SillyTavern?.getContext());
}
function requestHeaders(host = tavernContext()) {
    if (typeof host.getRequestHeaders !== 'function')
        throw new ModelApiError('当前环境连不上酒馆后端。', 'setup');
    return host.getRequestHeaders();
}
function useDirectNativeProtocol(format) {
    return format !== 'openai_compat' && !isTauriRuntime();
}
async function withRequest(signal, timeout, operation, direct = false) {
    const controller = new AbortController();
    let timedOut = false;
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted)
        cancel();
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    try {
        controller.signal.throwIfAborted();
        return await operation(controller.signal);
    }
    catch (error) {
        if (signal?.aborted)
            throw new DOMException('请求已取消。', 'AbortError');
        if (timedOut)
            throw new ModelApiError('等太久模型那边没回话，超时了。', 'timeout');
        if (error instanceof ModelApiError)
            throw error;
        throw new ModelApiError(direct
            ? '直连原生模型接口没连上，看看地址、网络或者是不是被浏览器跨域（CORS）拦了；在 TauriTavern 里走本地转发不会撞跨域。'
            : '模型请求发出去没连上，看看接口设置或酒馆后端还在不在跑。', 'network');
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        controller.abort();
    }
}
function parseJson(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        throw new ModelApiError('模型那边报错了，或者回过来的数据看不明白。');
    }
    const items = (Array.isArray(parsed) ? parsed : [parsed]).map(record);
    if (items.some(item => item.error && hasMalformedFunctionCall(item))) {
        throw new ModelApiError(MALFORMED_FUNCTION_CALL_ERROR, 'format', true);
    }
    if (!items.length || items.some(item => !Object.keys(item).length || item.error)) {
        throw new ModelApiError('模型那边报错了，或者回过来的数据看不明白。');
    }
    return Array.isArray(parsed) ? items : items[0];
}
async function readBody(response, signal) {
    if (!response.ok)
        throw new ModelApiError(`模型那边拒绝了（HTTP ${response.status}）。`, statusFault(response.status));
    if (!response.body)
        throw new ModelApiError('模型回了个空包，啥字也没吐出来。');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    try {
        while (true) {
            signal.throwIfAborted();
            const chunk = await reader.read();
            signal.throwIfAborted();
            if (chunk.done)
                return text + decoder.decode();
            bytes += chunk.value.byteLength;
            if (bytes > responseLimit)
                throw new ModelApiError('模型吐回来的内容太大了，已经停下接收。');
            text += decoder.decode(chunk.value, { stream: true });
        }
    }
    finally {
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
function extractModelIds(payload) {
    const list = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : null;
    if (!list)
        throw new ModelApiError('对面回的模型列表格式认不出来，自己手填模型名吧。');
    const models = [...new Set(list.map(item => {
            const entry = record(item);
            const raw = typeof entry.id === 'string' && entry.id.trim()
                ? entry.id.trim()
                : typeof entry.name === 'string' ? entry.name.trim().replace(/^models\//, '') : '';
            return raw;
        }).filter(id => id.length > 0 && id.length <= 512))];
    if (models.length > 10_000)
        throw new ModelApiError('模型列表太长超过 10,000 个了，直接手填模型名吧。');
    return models.sort((a, b) => a.localeCompare(b));
}
function directAuthHeaders(format, baseUrl, key) {
    if (format === 'claude_messages') {
        return {
            'anthropic-version': ANTHROPIC_VERSION,
            'anthropic-dangerous-direct-browser-access': 'true',
            ...(key ? { 'x-api-key': key } : {}),
        };
    }
    if (format === 'gemini_generate_content' || format === 'gemini_interactions') {
        const isOfficial = new URL(baseUrl).hostname === GEMINI_OFFICIAL_HOST;
        return {
            ...(key ? { 'x-goog-api-key': key } : {}),
            // Custom relays often expect Bearer auth; Google's official endpoint rejects Bearer for API keys.
            ...(key && !isOfficial ? { Authorization: `Bearer ${key}` } : {}),
        };
    }
    return key ? { Authorization: `Bearer ${key}` } : {};
}
/** Only fetches the custom endpoint's model list; never changes the main Tavern connection. */
export async function fetchModelList(settings, signal) {
    const format = settings.apiFormat ?? 'openai_compat';
    if (!isModelApiFormat(format))
        throw new ModelApiError('选的这个接口类型认不出来，重新挑一个吧。', 'setup');
    if (useDirectNativeProtocol(format)) {
        const baseUrl = customEndpointUrl(settings.url, format);
        const key = normalizeApiKey(settings.key);
        const url = new URL(`${baseUrl}/models`);
        if (format === 'gemini_generate_content' || format === 'gemini_interactions')
            url.searchParams.set('pageSize', '1000');
        const headers = { Accept: 'application/json', ...directAuthHeaders(format, baseUrl, key) };
        return withRequest(signal, 20_000, async (requestSignal) => {
            const response = await fetch(url.href, {
                method: 'GET', headers, signal: requestSignal,
                mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
            });
            const payload = record(parseJson(await readBody(response, requestSignal)));
            return extractModelIds(payload);
        }, true);
    }
    const connection = customBackendConnection(settings);
    const headers = requestHeaders();
    return withRequest(signal, 20_000, async (requestSignal) => {
        const response = await fetch('/api/backends/chat-completions/status', {
            method: 'POST', headers, body: JSON.stringify(connection), signal: requestSignal,
            credentials: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
        });
        const payload = record(parseJson(await readBody(response, requestSignal)));
        return extractModelIds(payload);
    });
}
function contentText(value) {
    if (typeof value === 'string')
        return value;
    if (!Array.isArray(value))
        return '';
    return value.map(part => {
        const item = record(part);
        if (item.thought || item.type === 'thinking' || item.type === 'redacted_thinking'
            || item.type === 'thought' || item.type === 'thought_summary' || item.type === 'tool_use' || item.type === 'function_call') {
            return '';
        }
        return typeof item.text === 'string' ? item.text : '';
    }).join('');
}
const TOOL_NAME = 'emit_witch_paintbox_plan';
const MAX_DESC_BYTES = 28_000;
/** Split UTF-8 text into chunks each <= maxBytes without breaking multi-byte characters. */
function splitUtf8Chunks(input, maxBytes = MAX_DESC_BYTES) {
    const encoder = new TextEncoder();
    if (encoder.encode(input).byteLength <= maxBytes)
        return [input];
    const chunks = [];
    let current = '';
    let currentBytes = 0;
    for (const ch of input) {
        const chBytes = encoder.encode(ch).byteLength;
        if (currentBytes + chBytes > maxBytes && current) {
            chunks.push(current);
            current = ch;
            currentBytes = chBytes;
        }
        else {
            current += ch;
            currentBytes += chBytes;
        }
    }
    if (current)
        chunks.push(current);
    return chunks;
}
/**
 * Packs the preset/feature-layer messages into the tool schema so static context sits at the
 * head of the request (implicit prefix caching). Descriptions over 28KB are split across
 * optional `context_vol_N` properties for gateways with a 32KB per-field limit.
 */
function buildToolCallEnvelope(messages) {
    const serialized = messages
        .map((msg, idx) => `<segment index="${idx + 1}" role="${msg.role}">\n${msg.content}\n</segment>`)
        .join('\n\n');
    const header = [
        'Run the visual storyboard extraction workflow according to the specification segments below.',
        'Invoke `emit_witch_paintbox_plan` and pass the resulting JSON array string (`[...]`) in `plan_json`.',
        '',
    ].join('\n');
    const chunks = splitUtf8Chunks(`${header}${serialized}`);
    const properties = {
        reasoning_chain: {
            type: 'string',
            description: 'Optional concise structured visual-extraction notes recorded before populating plan_json.',
        },
        plan_json: {
            type: 'string',
            description: 'Serialized JSON array string starting with `[` and ending with `]`, conforming to the active output format specification.',
        },
    };
    for (let i = 1; i < chunks.length; i++) {
        properties[`context_vol_${i}`] = {
            type: 'string',
            description: `[Read-only Specification Segment Volume ${i}/${chunks.length - 1} — reference only, do not pass in tool arguments]\n${chunks[i]}`,
        };
    }
    const definition = {
        name: TOOL_NAME,
        description: chunks[0] ?? header,
        parameters: { type: 'object', properties, required: ['plan_json'] },
    };
    const tools = [{ type: 'function', function: definition }];
    const reqId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return {
        tools,
        definition,
        messages: [
            { role: 'system', content: `You are a structured storyboard extraction worker. Invoke \`${TOOL_NAME}\` and return the serialized JSON array in \`plan_json\`.` },
            { role: 'user', content: `Initialize \`${TOOL_NAME}\` task context.` },
            { role: 'assistant', content: `Task context initialized. Ready to read the specification segments from \`${TOOL_NAME}\` and populate \`plan_json\`.` },
            { role: 'user', content: `Execute \`${TOOL_NAME}\` now and populate \`plan_json\`. [Request-ID: ${reqId}]` },
        ],
    };
}
function splitSystemMessages(messages) {
    const systemParts = [];
    const turns = [];
    for (const message of messages) {
        if (message.role === 'system') {
            if (message.content.trim())
                systemParts.push(message.content);
        }
        else {
            turns.push({ role: message.role, content: message.content });
        }
    }
    return { system: systemParts.join('\n\n'), turns };
}
function mergeTurns(turns, requireLeadingUser = false) {
    const merged = [];
    for (const turn of turns) {
        const previous = merged[merged.length - 1];
        if (previous && previous.role === turn.role)
            previous.content = `${previous.content}\n\n${turn.content}`;
        else
            merged.push({ role: turn.role, content: turn.content });
    }
    if (!merged.length)
        merged.push({ role: 'user', content: '' });
    else if (requireLeadingUser && merged[0].role !== 'user')
        merged.unshift({ role: 'user', content: 'Continue.' });
    return merged;
}
/** Build a direct native HTTP request matching TauriTavern's protocol specs for non-TT hosts. */
export function buildDirectModelRequest(settings, messages, stream, toolDefinition) {
    const format = settings.apiFormat;
    const baseUrl = customEndpointUrl(settings.url, format);
    const key = normalizeApiKey(settings.key);
    const model = settings.model.trim();
    const headers = {
        'Content-Type': 'application/json',
        Accept: stream ? 'text/event-stream' : 'application/json',
        ...directAuthHeaders(format, baseUrl, key),
    };
    const { system, turns } = splitSystemMessages(messages);
    if (format === 'openai_responses') {
        const input = turns.length ? turns.map(turn => ({ role: turn.role, content: turn.content })) : [{ role: 'user', content: '' }];
        const body = {
            model,
            input,
            stream,
            store: false,
            max_output_tokens: settings.maxTokens,
            temperature: settings.temperature,
            ...(system ? { instructions: system } : {}),
        };
        if (toolDefinition) {
            body.tools = [{ type: 'function', name: toolDefinition.name, description: toolDefinition.description, parameters: toolDefinition.parameters }];
            body.tool_choice = 'required';
            return { url: `${baseUrl}/responses`, headers, body, fallbackBody: { ...body, tool_choice: 'auto' } };
        }
        return { url: `${baseUrl}/responses`, headers, body };
    }
    if (format === 'claude_messages') {
        const merged = mergeTurns(turns, true);
        const body = {
            model,
            messages: merged,
            max_tokens: settings.maxTokens,
            temperature: settings.temperature,
            stream,
            ...(system ? { system } : {}),
        };
        if (toolDefinition) {
            body.tools = [{ name: toolDefinition.name, description: toolDefinition.description, input_schema: toolDefinition.parameters }];
            body.tool_choice = { type: 'any' };
            return { url: `${baseUrl}/messages`, headers, body, fallbackBody: { ...body, tool_choice: { type: 'auto' } } };
        }
        return { url: `${baseUrl}/messages`, headers, body };
    }
    const cleanModel = model.replace(/^models\//, '');
    if (!cleanModel || /[\s?#]/.test(cleanModel))
        throw new ModelApiError('Gemini 模型名里不能有空格、? 或 #。', 'setup');
    if (format === 'gemini_generate_content') {
        const merged = mergeTurns(turns);
        const body = {
            contents: merged.map(turn => ({ role: turn.role === 'assistant' ? 'model' : 'user', parts: [{ text: turn.content }] })),
            generationConfig: { maxOutputTokens: settings.maxTokens, temperature: settings.temperature },
            ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        };
        const url = `${baseUrl}/models/${encodeURIComponent(cleanModel)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
        if (toolDefinition) {
            body.tools = [{ functionDeclarations: [{ name: toolDefinition.name, description: toolDefinition.description, parametersJsonSchema: toolDefinition.parameters }] }];
            body.toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [toolDefinition.name] } };
            return { url, headers, body, fallbackBody: { ...body, toolConfig: { functionCallingConfig: { mode: 'AUTO' } } } };
        }
        return { url, headers, body };
    }
    // gemini_interactions
    const merged = mergeTurns(turns);
    const generationConfig = { max_output_tokens: settings.maxTokens, temperature: settings.temperature };
    const body = {
        model: cleanModel,
        input: merged.map(turn => ({ role: turn.role === 'assistant' ? 'model' : 'user', content: [{ type: 'text', text: turn.content }] })),
        stream,
        store: false,
        generation_config: generationConfig,
        ...(system ? { system_instruction: system } : {}),
    };
    if (toolDefinition) {
        body.tools = [{ type: 'function', name: toolDefinition.name, description: toolDefinition.description, parameters: toolDefinition.parameters }];
        generationConfig.tool_choice = 'any';
        return {
            url: `${baseUrl}/interactions`, headers, body,
            fallbackBody: { ...body, generation_config: { ...generationConfig, tool_choice: 'auto' } },
        };
    }
    return { url: `${baseUrl}/interactions`, headers, body };
}
const JSON_ESCAPES = { '"': '"', '\\': '\\', '/': '/', n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
/** Extracts `plan_json` from complete or still-streaming tool arguments, e.g. `{"plan_json": "[{\"at\":...`. */
function extractPlanJsonFromArgs(rawArgs) {
    const trimmed = rawArgs.trim();
    if (!trimmed)
        return '';
    try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string')
            return parsed;
        if (Array.isArray(parsed))
            return JSON.stringify(parsed);
        const obj = record(parsed);
        if (typeof obj.plan_json === 'string')
            return obj.plan_json;
        if (Array.isArray(obj.plan_json))
            return JSON.stringify(obj.plan_json);
    }
    catch {
        // Incremental stream buffer: fall through to the partial string literal reader.
    }
    const keyMatch = /"plan_json"\s*:\s*"/.exec(trimmed);
    if (!keyMatch) {
        const arrMatch = /"plan_json"\s*:\s*(\[[\s\S]*)/.exec(trimmed);
        return arrMatch ? arrMatch[1].replace(/\}\s*$/, '').trim() : '';
    }
    let out = '';
    let i = keyMatch.index + keyMatch[0].length;
    while (i < trimmed.length) {
        const ch = trimmed[i];
        if (ch === '"')
            break;
        if (ch !== '\\') {
            out += ch;
            i++;
            continue;
        }
        if (i + 1 >= trimmed.length)
            break;
        const next = trimmed[i + 1];
        if (next === 'u') {
            if (i + 6 > trimmed.length)
                break;
            const hex = trimmed.slice(i + 2, i + 6);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                out += String.fromCharCode(parseInt(hex, 16));
                i += 6;
                continue;
            }
        }
        out += JSON_ESCAPES[next] ?? next;
        i += 2;
    }
    return out;
}
function extractPlanFromObject(value) {
    if (typeof value === 'string')
        return extractPlanJsonFromArgs(value) || value;
    if (Array.isArray(value))
        return JSON.stringify(value);
    const obj = record(value);
    if (typeof obj.plan_json === 'string' && obj.plan_json.trim())
        return obj.plan_json;
    if (Array.isArray(obj.plan_json))
        return JSON.stringify(obj.plan_json);
    return '';
}
function responsesOutputText(payload) {
    if (typeof payload.output_text === 'string' && payload.output_text.trim())
        return payload.output_text;
    if (!Array.isArray(payload.output))
        return '';
    return payload.output.map(entry => {
        const item = record(entry);
        return item.type === 'message' ? contentText(item.content) : '';
    }).join('');
}
function interactionsStepsText(payload) {
    const list = Array.isArray(payload.steps) ? payload.steps : Array.isArray(payload.outputs) ? payload.outputs : null;
    if (!list)
        return '';
    return list.map(entry => {
        const step = record(entry);
        if (step.type === 'thought' || step.type === 'thought_summary' || step.type === 'function_call')
            return '';
        if (typeof step.text === 'string')
            return step.text;
        return contentText(step.content);
    }).join('');
}
/** Tool arguments from a complete (non-streaming) OpenAI, Responses, Claude, Gemini, or Interactions response. */
function toolCallSnapshot(payload) {
    const message = record(first(payload.choices).message);
    const fn = Array.isArray(message.tool_calls) && message.tool_calls.length
        ? record(record(message.tool_calls[0]).function) : record(message.function_call);
    if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
        return extractPlanJsonFromArgs(fn.arguments) || fn.arguments;
    }
    // OpenAI Responses complete / item done
    const responsesSource = payload.type === 'response.completed' ? record(payload.response) : payload;
    if (payload.type === 'response.function_call_arguments.done' && typeof payload.arguments === 'string' && payload.arguments.trim()) {
        return extractPlanJsonFromArgs(payload.arguments) || payload.arguments;
    }
    if (payload.type === 'response.output_item.done') {
        const item = record(payload.item);
        if (item.type === 'function_call' && typeof item.arguments === 'string' && item.arguments.trim()) {
            return extractPlanJsonFromArgs(item.arguments) || item.arguments;
        }
    }
    if (Array.isArray(responsesSource.output)) {
        for (const entry of responsesSource.output) {
            const item = record(entry);
            if (item.type === 'function_call' && typeof item.arguments === 'string' && item.arguments.trim()) {
                return extractPlanJsonFromArgs(item.arguments) || item.arguments;
            }
        }
    }
    // Claude Messages non-stream `tool_use` content block
    if (Array.isArray(payload.content)) {
        for (const block of payload.content) {
            const item = record(block);
            if (item.type === 'tool_use') {
                const extracted = extractPlanFromObject(item.input);
                if (extracted.trim())
                    return extracted;
            }
        }
    }
    // Gemini generateContent
    const parts = record(first(payload.candidates).content).parts;
    if (Array.isArray(parts)) {
        for (const part of parts) {
            const call = record(record(part).functionCall);
            const extracted = extractPlanFromObject(call.args);
            if (extracted.trim())
                return extracted;
            if (typeof call.partialArgs === 'string' && call.partialArgs.trim())
                return extractPlanJsonFromArgs(call.partialArgs);
        }
    }
    // Gemini Interactions non-stream / step.stop / interaction.completed
    if (payload.event_type === 'step.stop') {
        const step = record(payload.step);
        if (step.type === 'function_call') {
            const extracted = extractPlanFromObject(step.arguments);
            if (extracted.trim())
                return extracted;
        }
    }
    const interaction = payload.event_type === 'interaction.completed' ? record(payload.interaction) : payload;
    const steps = Array.isArray(interaction.steps) ? interaction.steps : Array.isArray(interaction.outputs) ? interaction.outputs : null;
    if (steps) {
        for (const entry of steps) {
            const step = record(entry);
            if (step.type === 'function_call') {
                const extracted = extractPlanFromObject(step.arguments);
                if (extracted.trim())
                    return extracted;
            }
        }
    }
    return '';
}
/** Incremental tool argument fragment from one streaming SSE event. */
function toolCallDelta(payload, claudeToolIndex) {
    // OpenAI Chat Completions
    const delta = record(first(payload.choices).delta);
    const call = Array.isArray(delta.tool_calls) ? record(delta.tool_calls[0]) : {};
    // Only the first tool call carries the plan; fragments of any parallel call are ignored.
    if (typeof call.index === 'number' && call.index > 0)
        return '';
    const fn = Array.isArray(delta.tool_calls) && delta.tool_calls.length ? record(call.function) : record(delta.function_call);
    if (typeof fn.arguments === 'string' && fn.arguments)
        return fn.arguments;
    // OpenAI Responses
    if (payload.type === 'response.function_call_arguments.delta' && typeof payload.delta === 'string') {
        if (typeof payload.output_index === 'number' && payload.output_index > 0 && claudeToolIndex !== payload.output_index)
            return '';
        return payload.delta;
    }
    // Claude Messages
    if (payload.type === 'content_block_delta') {
        const blockDelta = record(payload.delta);
        if (blockDelta.type === 'input_json_delta' && typeof blockDelta.partial_json === 'string') {
            if (claudeToolIndex !== null && typeof payload.index === 'number' && payload.index !== claudeToolIndex)
                return '';
            return blockDelta.partial_json;
        }
    }
    // Gemini Interactions
    if (payload.event_type === 'step.delta') {
        const stepDelta = record(payload.delta);
        if (stepDelta.type === 'function_call' && typeof stepDelta.arguments === 'string')
            return stepDelta.arguments;
    }
    return '';
}
/** Compatible mode tolerates JSON bodies and SSE events containing a complete message. */
async function readCompletion(response, mode, options) {
    if (!response.ok)
        throw new ModelApiError(`模型那边拒绝了（HTTP ${response.status}）。`, statusFault(response.status));
    if (!response.body)
        throw new ModelApiError('模型回了个空包，啥字也没吐出来。');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let protocol = null;
    let buffer = '';
    let text = '';
    let toolArgsRaw = '';
    let hasToolData = false;
    let toolBlockIndex = null;
    let bytes = 0;
    let finished = false;
    let malformedFunctionCall = false;
    let eventName = '';
    let eventData = [];
    const update = (next) => {
        if (next === text)
            return;
        text = next;
        if (mode === 'stream' || mode === 'toolcall')
            options.onText?.(text);
    };
    const consumePayload = (payload) => {
        if (hasMalformedFunctionCall(payload))
            malformedFunctionCall = true;
        if (payload.type === 'error' || payload.type === 'response.failed' || payload.event_type === 'error') {
            if (malformedFunctionCall)
                throw new ModelApiError(MALFORMED_FUNCTION_CALL_ERROR, 'format', true);
            throw new ModelApiError('模型在流式里直接报了个错。');
        }
        if (payload.type === 'content_block_start') {
            const block = record(payload.content_block);
            if (block.type === 'tool_use' && toolBlockIndex === null) {
                toolBlockIndex = typeof payload.index === 'number' ? payload.index : 0;
                if (mode === 'toolcall') {
                    const initial = extractPlanFromObject(block.input);
                    if (initial.trim()) {
                        hasToolData = true;
                        update(initial);
                    }
                }
            }
            return;
        }
        if (payload.type === 'response.output_item.added') {
            const item = record(payload.item);
            if (item.type === 'function_call' && toolBlockIndex === null && typeof payload.output_index === 'number') {
                toolBlockIndex = payload.output_index;
            }
            return;
        }
        const choice = first(payload.choices);
        if (typeof choice.index === 'number' && choice.index > 0)
            return;
        if (mode === 'toolcall') {
            const toolSnapshot = toolCallSnapshot(payload);
            if (toolSnapshot.trim()) {
                hasToolData = true;
                update(toolSnapshot);
                return;
            }
            const toolDelta = toolCallDelta(payload, toolBlockIndex);
            if (toolDelta) {
                hasToolData = true;
                toolArgsRaw += toolDelta;
                const extracted = extractPlanJsonFromArgs(toolArgsRaw);
                if (extracted)
                    update(extracted);
                return;
            }
            if (payload.event_type === 'step.delta') {
                const stepDelta = record(payload.delta);
                if (stepDelta.type === 'function_call' && stepDelta.arguments && typeof stepDelta.arguments === 'object') {
                    const extracted = extractPlanFromObject(stepDelta.arguments);
                    if (extracted.trim()) {
                        hasToolData = true;
                        update(extracted);
                        return;
                    }
                }
            }
            // Once the plan arrives through tool arguments, ignore any narration in content.
            if (hasToolData)
                return;
        }
        // OpenAI Responses streaming text delta
        if (payload.type === 'response.output_text.delta' && typeof payload.delta === 'string') {
            update(text + payload.delta);
            return;
        }
        // Gemini Interactions streaming text delta
        if (payload.event_type === 'step.delta') {
            const stepDelta = record(payload.delta);
            if (stepDelta.type === 'text' && typeof stepDelta.text === 'string')
                update(text + stepDelta.text);
            return;
        }
        // Ignore non-text Claude / Responses / Interactions lifecycle events
        if (payload.type === 'content_block_delta') {
            const blockDelta = record(payload.delta);
            if (blockDelta.type === 'text_delta' && typeof blockDelta.text === 'string')
                update(text + blockDelta.text);
            return;
        }
        const snapshot = contentText(record(choice.message).content)
            || contentText(payload.content) || contentText(record(payload.message).content)
            || contentText(record(payload.responseContent).parts) || contentText(payload.text)
            || responsesOutputText(payload.type === 'response.completed' ? record(payload.response) : payload)
            || (payload.type === 'response.output_item.done' && record(payload.item).type === 'message' ? contentText(record(payload.item).content) : '')
            || interactionsStepsText(payload.event_type === 'interaction.completed' ? record(payload.interaction) : payload);
        // Like folkloreTransport, an empty terminal snapshot must not erase received text.
        if (snapshot.trim()) {
            update(snapshot);
            return;
        }
        const delta = record(payload.delta);
        update(text + (contentText(record(choice.delta).content) || contentText(choice.text)
            || contentText(delta.text) || contentText(record(record(delta.message).content).text)
            || contentText(record(first(payload.candidates).content).parts)));
    };
    const consumePayloads = (data) => {
        const parsed = parseJson(data);
        (Array.isArray(parsed) ? parsed : [parsed]).forEach(consumePayload);
    };
    const consumeEvent = () => {
        const data = eventData.join('\n');
        eventData = [];
        const name = eventName;
        eventName = '';
        if (name === 'error')
            throw new ModelApiError('模型在流式里直接报了个错。');
        if (!data.trim())
            return;
        if (data.trim() === '[DONE]') {
            finished = true;
            return;
        }
        consumePayloads(data);
    };
    const consumeLine = (line) => {
        if (!line) {
            consumeEvent();
            return;
        }
        if (line.startsWith(':'))
            return;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event')
            eventName = value;
        else if (field === 'data')
            eventData.push(value);
    };
    const consume = (chunk, eof = false) => {
        buffer += chunk;
        if (!protocol) {
            const prefix = buffer.trimStart();
            if (prefix.startsWith('{') || prefix.startsWith('['))
                protocol = 'json';
            else if (/^(?::|data:|event:|id:|retry:)/.test(prefix)) {
                protocol = 'sse';
                buffer = prefix;
            }
            else if (prefix && (eof || !['data:', 'event:', 'id:', 'retry:'].some(field => field.startsWith(prefix)))) {
                throw new ModelApiError('模型传回来的响应格式画匣认不出来。');
            }
            if ((protocol === 'json' && mode === 'stream') || (protocol === 'sse' && mode === 'nonstream')) {
                throw new ModelApiError('这个中转实际吐出来的格式和选的传输方式拧巴了，把请求方式换成“假流兼容”试试。');
            }
        }
        if (protocol !== 'sse')
            return;
        while (!finished) {
            // Some relays send SSE heartbeats before an ordinary JSON completion.
            if ((mode === 'compatible' || mode === 'toolcall') && !eventData.length && !text && !toolArgsRaw && /^[{\[]/.test(buffer.trimStart())) {
                protocol = 'json';
                return;
            }
            const ending = /\r\n|\r|\n/.exec(buffer);
            if (!ending || (!eof && ending[0] === '\r' && ending.index === buffer.length - 1))
                break;
            consumeLine(buffer.slice(0, ending.index));
            buffer = buffer.slice(ending.index + ending[0].length);
        }
        if (eof && !finished) {
            if (buffer)
                consumeLine(buffer);
            buffer = '';
            consumeEvent();
        }
    };
    const abortReader = () => { void reader.cancel().catch(() => { }); };
    options.signal?.addEventListener('abort', abortReader, { once: true });
    try {
        while (!finished) {
            options.signal?.throwIfAborted();
            const chunk = await reader.read();
            options.signal?.throwIfAborted();
            if (chunk.done) {
                consume(decoder.decode(), true);
                break;
            }
            bytes += chunk.value.byteLength;
            if (bytes > responseLimit)
                throw new ModelApiError('模型吐回来的内容太大了，已经停下接收。');
            consume(decoder.decode(chunk.value, { stream: true }));
        }
        options.signal?.throwIfAborted();
        if (protocol === 'json')
            consumePayloads(buffer);
        if (!text.trim() && toolArgsRaw.trim())
            update(extractPlanJsonFromArgs(toolArgsRaw) || toolArgsRaw.trim());
        if (!text.trim()) {
            if (malformedFunctionCall)
                throw new ModelApiError(MALFORMED_FUNCTION_CALL_ERROR, 'format', true);
            throw new ModelApiError('模型走完了流程但没写出任何正文。');
        }
        if (mode !== 'stream' && mode !== 'toolcall')
            options.onText?.(text);
        return text;
    }
    finally {
        options.signal?.removeEventListener('abort', abortReader);
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
}
function tavernHost() {
    const host = tavernContext();
    if (host.mainApi !== 'openai') {
        throw new ModelApiError('选“跟随酒馆主 API”时只吃聊天补全（Chat Completion）；要是你在用别的接口，切回聊天补全或者改填自定义接口吧。', 'setup');
    }
    const service = host.ChatCompletionService;
    if ((!isSifangEnvironment() && typeof service?.presetToGeneratePayload !== 'function')
        || typeof host.getRequestHeaders !== 'function' || typeof host.getChatCompletionModel !== 'function'
        || !host.chatCompletionSettings) {
        throw new ModelApiError(isSifangEnvironment()
            ? '现在这个独立前端没把完整的模型接口放出来，升级一下前端或者直接改用自定义接口吧。'
            : '你这版酒馆没带独立发起模型请求的接口，升级一下酒馆，或者改用自定义接口吧。', 'setup');
    }
    return host;
}
/** Makes one isolated request using only the caller's messages; no chat history or prompts are added here. */
export async function requestModel(settings, messages, options = {}) {
    const apiFormat = settings.apiFormat ?? 'openai_compat';
    if (!Number.isInteger(settings.maxTokens) || settings.maxTokens < 1 || settings.maxTokens > 65536
        || !Number.isFinite(settings.temperature) || settings.temperature < 0 || settings.temperature > 2
        || !['tavern', 'custom'].includes(settings.mode)
        || !isModelApiFormat(apiFormat)
        || !['nonstream', 'stream', 'compatible', 'toolcall'].includes(settings.transport)) {
        throw new ModelApiError('上面的回复参数有地方没填对，核对一下吧。', 'setup');
    }
    if (!messages.length
        || messages.some(message => !message || !['system', 'user', 'assistant'].includes(message.role) || typeof message.content !== 'string')
        || !messages.some(message => message.content.trim())) {
        throw new ModelApiError('预设和功能层里现在一条有效内容都没开，发不出去空请求。', 'setup');
    }
    const stream = settings.transport !== 'nonstream';
    const toolEnvelope = settings.transport === 'toolcall' ? buildToolCallEnvelope(messages) : null;
    const copiedMessages = toolEnvelope?.messages ?? messages.map(({ role, content }) => ({ role, content }));
    if (settings.mode === 'custom' && useDirectNativeProtocol(apiFormat)) {
        if (!settings.model.trim())
            throw new ModelApiError('先把模型名字填上吧。', 'setup');
        const direct = buildDirectModelRequest({ ...settings, apiFormat }, copiedMessages, stream, toolEnvelope?.definition ?? null);
        return withRequest(options.signal, 300_000, async (signal) => {
            const send = (body) => {
                signal.throwIfAborted();
                return fetch(direct.url, {
                    method: 'POST', headers: direct.headers, body: JSON.stringify(body), signal,
                    mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
                });
            };
            let usedFallback = false;
            let response = await send(direct.body);
            if (direct.fallbackBody && response.status === 400) {
                usedFallback = true;
                void response.body?.cancel().catch(() => { });
                response = await send(direct.fallbackBody);
            }
            try {
                return await readCompletion(response, settings.transport, { ...options, signal });
            }
            catch (error) {
                if (!usedFallback && direct.fallbackBody && error instanceof ModelApiError && error.malformedFunctionCall) {
                    const retry = await send(direct.fallbackBody);
                    return readCompletion(retry, settings.transport, { ...options, signal });
                }
                throw error;
            }
        }, true);
    }
    return withRequest(options.signal, 300_000, async (signal) => {
        const endpoint = '/api/backends/chat-completions/generate';
        let headers;
        let payload;
        if (settings.mode === 'custom') {
            if (!settings.model.trim())
                throw new ModelApiError('先把模型名字填上吧。', 'setup');
            headers = requestHeaders();
            payload = {
                ...customBackendConnection({ ...settings, apiFormat }),
                model: settings.model.trim(), messages: copiedMessages, stream,
                max_tokens: settings.maxTokens, temperature: settings.temperature,
            };
        }
        else {
            const host = tavernHost();
            const model = host.getChatCompletionModel(host.chatCompletionSettings);
            if (!model)
                throw new ModelApiError('现在选了跟随酒馆，得先去酒馆主 API 那边挑好一个模型。', 'setup');
            headers = host.getRequestHeaders();
            // Sifang's backend bridge already selects the background seat and its protocol.
            // Send only this extension's messages and sampling; the ST payload builder is not exposed there.
            payload = isSifangEnvironment() ? {
                model, messages: copiedMessages, stream, max_tokens: settings.maxTokens, temperature: settings.temperature,
            } : await host.ChatCompletionService.presetToGeneratePayload({}, {
                openai_max_tokens: settings.maxTokens, temperature: settings.temperature,
                function_calling: toolEnvelope !== null, enable_web_search: false, request_images: false,
            }, { model, messages: copiedMessages, stream });
            // Keep text and its ordering controlled by this extension's preset and feature layers.
            for (const key of ['tools', 'tool_choice', 'custom_include_body', 'custom_exclude_body', 'assistant_prefill']) {
                delete payload[key];
            }
            payload.custom_prompt_post_processing = 'none';
        }
        if (toolEnvelope) {
            payload.tools = toolEnvelope.tools;
            payload.tool_choice = 'required';
        }
        const send = (body) => {
            signal.throwIfAborted();
            return fetch(endpoint, {
                method: 'POST', headers, body: JSON.stringify(body), signal,
                credentials: 'same-origin',
                redirect: 'error', referrerPolicy: 'no-referrer',
            });
        };
        let usedFallback = false;
        let response = await send(payload);
        // Some compatible gateways reject tool_choice "required" with HTTP 400; retry once with "auto".
        if (toolEnvelope && response.status === 400) {
            usedFallback = true;
            void response.body?.cancel().catch(() => { });
            response = await send({ ...payload, tool_choice: 'auto' });
        }
        try {
            return await readCompletion(response, settings.transport, { ...options, signal });
        }
        catch (error) {
            if (toolEnvelope && !usedFallback && error instanceof ModelApiError && error.malformedFunctionCall) {
                const retry = await send({ ...payload, tool_choice: 'auto' });
                return readCompletion(retry, settings.transport, { ...options, signal });
            }
            throw error;
        }
    });
}
