import assert from 'node:assert/strict';
import { test } from 'node:test';
import { customEndpointUrl, fetchModelList, requestModel } from '../dist/model-api.js';
import { defaultModelSettings, validateModelSettings } from '../dist/model-settings.js';
import { MODEL_API_FORMATS } from '../dist/model-types.js';
import { modelSettingsView } from '../dist/model-view.js';
import { imageSettingsView } from '../dist/image-view.js';
import { defaultImageSettings } from '../dist/image-settings.js';
import { imageApiIcon, modelApiIcon } from '../dist/api-icons.js';

function sseResponse(frames) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function makeSettings(overrides = {}) {
  return {
    ...defaultModelSettings(),
    mode: 'custom',
    apiFormat: 'openai_compat',
    url: 'https://api.example.invalid',
    key: 'sk-test-key',
    model: 'test-model',
    maxTokens: 512,
    temperature: 0.7,
    transport: 'compatible',
    ...overrides,
  };
}

const sampleMessages = [
  { role: 'system', content: 'System instruction' },
  { role: 'user', content: 'Scene one' },
];

test('customEndpointUrl normalizes all 5 TauriTavern formats accurately', () => {
  assert.equal(customEndpointUrl('https://api.openai.com', 'openai_compat'), 'https://api.openai.com/v1');
  assert.equal(customEndpointUrl('https://relay.invalid/v1/chat/completions', 'openai_compat'), 'https://relay.invalid/v1');
  assert.equal(customEndpointUrl('https://api.openai.com/v1/responses', 'openai_responses'), 'https://api.openai.com/v1');
  assert.equal(customEndpointUrl('https://api.anthropic.com/v1/messages', 'claude_messages'), 'https://api.anthropic.com/v1');
  assert.equal(customEndpointUrl('https://api.anthropic.com', 'claude_messages'), 'https://api.anthropic.com/v1');
  assert.equal(customEndpointUrl('https://generativelanguage.googleapis.com', 'gemini_generate_content'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(customEndpointUrl('https://proxy.invalid/gemini/v1/models/gemini-2.5-pro:generateContent', 'gemini_generate_content'), 'https://proxy.invalid/gemini/v1');
  assert.equal(customEndpointUrl('https://generativelanguage.googleapis.com/v1beta/interactions', 'gemini_interactions'), 'https://generativelanguage.googleapis.com/v1beta');
  assert.equal(customEndpointUrl('https://proxy.invalid/google', 'gemini_interactions'), 'https://proxy.invalid/google/v1beta');
});

test('TauriTavern runtime routes all non-compat custom formats through /api/backends/chat-completions/*', async t => {
  const calls = [];
  const prevTauri = globalThis.__TAURI_RUNNING__;
  const prevST = globalThis.SillyTavern;
  globalThis.__TAURI_RUNNING__ = true;
  globalThis.SillyTavern = { getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF-Token': 'tt' }) }) };
  t.after(() => {
    if (prevTauri === undefined) delete globalThis.__TAURI_RUNNING__; else globalThis.__TAURI_RUNNING__ = prevTauri;
    if (prevST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = prevST;
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, body });
    if (String(url).endsWith('/status')) return Response.json({ data: [{ id: 'claude-sonnet-4-5' }] });
    return sseResponse([
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hidden"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"[{\\"at\\":\\"P001\\"}]"}}\n\n',
    ]);
  });

  const models = await fetchModelList({ apiFormat: 'claude_messages', url: 'https://api.anthropic.com', key: 'sk-ant-1' });
  assert.deepEqual(models, ['claude-sonnet-4-5']);
  assert.equal(calls[0].url, '/api/backends/chat-completions/status');
  assert.deepEqual(calls[0].body, {
    chat_completion_source: 'custom',
    custom_api_format: 'claude_messages',
    custom_url: '',
    reverse_proxy: 'https://api.anthropic.com/v1',
    proxy_password: 'sk-ant-1',
    custom_prompt_post_processing: 'none',
    use_sysprompt: true,
  });

  const text = await requestModel(makeSettings({ apiFormat: 'claude_messages', url: 'https://api.anthropic.com', key: 'sk-ant-1', model: 'claude-sonnet-4-5' }), sampleMessages);
  assert.equal(text, '[{"at":"P001"}]');
  assert.equal(calls[1].url, '/api/backends/chat-completions/generate');
  assert.equal(calls[1].body.custom_api_format, 'claude_messages');
  assert.equal(calls[1].body.reverse_proxy, 'https://api.anthropic.com/v1');
  assert.equal(calls[1].body.proxy_password, 'sk-ant-1');
  assert.equal(calls[1].body.use_sysprompt, true);
});

test('non-TT runtime executes native OpenAI Responses, Claude Messages, Gemini generateContent, and Gemini Interactions directly', async t => {
  const prevTauri = globalThis.__TAURI_RUNNING__;
  const prevTT = globalThis.__TAURITAVERN__;
  delete globalThis.__TAURI_RUNNING__;
  delete globalThis.__TAURITAVERN__;
  t.after(() => {
    if (prevTauri !== undefined) globalThis.__TAURI_RUNNING__ = prevTauri;
    if (prevTT !== undefined) globalThis.__TAURITAVERN__ = prevTT;
  });

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : undefined;
    calls.push({ url: String(url), headers: options?.headers, body });
    const target = String(url);
    if (target.endsWith('/responses')) {
      return sseResponse([
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello "}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"responses"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"output":[]}}\n\n',
      ]);
    }
    if (target.endsWith('/messages')) {
      if (body.tool_choice?.type === 'any') return new Response('bad tool_choice', { status: 400 });
      return sseResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"emit_witch_paintbox_plan","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"plan_json\\":\\"[{\\\\\\"at\\\\\\":\\\\\\"P001\\\\\\"}]\\"}"}}\n\n',
      ]);
    }
    if (target.includes(':generateContent')) {
      return Response.json({
        candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'gemini-ok' }] } }],
      });
    }
    if (target.endsWith('/interactions')) {
      return sseResponse([
        'data: {"event_type":"step.delta","delta":{"type":"thought_summary","text":"secret"}}\n\n',
        'data: {"event_type":"step.delta","delta":{"type":"text","text":"inter"}}\n\n',
        'data: {"event_type":"step.delta","delta":{"type":"text","text":"actions-ok"}}\n\n',
      ]);
    }
    if (target.includes('/models')) {
      return Response.json({ models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/gemini-2.5-flash' }] });
    }
    throw new Error(`Unexpected URL: ${target}`);
  });

  // 1. OpenAI Responses streaming
  const r1 = await requestModel(makeSettings({ apiFormat: 'openai_responses', url: 'https://api.openai.com', transport: 'stream' }), sampleMessages);
  assert.equal(r1, 'hello responses');
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
  assert.equal(calls[0].body.instructions, 'System instruction');
  assert.equal(calls[0].body.store, false);

  // 2. Claude Messages toolcall + 400 fallback to auto
  const r2 = await requestModel(makeSettings({ apiFormat: 'claude_messages', url: 'https://api.anthropic.com', key: 'sk-ant', transport: 'toolcall' }), sampleMessages);
  assert.equal(r2, '[{"at":"P001"}]');
  assert.equal(calls[1].body.tool_choice.type, 'any');
  assert.equal(calls[2].body.tool_choice.type, 'auto');
  assert.equal(calls[1].headers['x-api-key'], 'sk-ant');
  assert.equal(calls[1].headers['anthropic-dangerous-direct-browser-access'], 'true');

  // 3. Gemini generateContent non-stream on official host (no Bearer header!)
  const r3 = await requestModel(makeSettings({
    apiFormat: 'gemini_generate_content', url: 'https://generativelanguage.googleapis.com',
    key: 'AIza-test', model: 'models/gemini-2.5-pro', transport: 'nonstream',
  }), sampleMessages);
  assert.equal(r3, 'gemini-ok');
  assert.equal(calls[3].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent');
  assert.equal(calls[3].headers['x-goog-api-key'], 'AIza-test');
  assert.equal(calls[3].headers.Authorization, undefined);

  // 4. Gemini Interactions streaming on custom relay (sends both x-goog-api-key and Bearer)
  const r4 = await requestModel(makeSettings({
    apiFormat: 'gemini_interactions', url: 'https://relay.invalid/google',
    key: 'relay-key', model: 'gemini-2.5-flash', transport: 'stream',
  }), sampleMessages);
  assert.equal(r4, 'interactions-ok');
  assert.equal(calls[4].url, 'https://relay.invalid/google/v1beta/interactions');
  assert.equal(calls[4].headers['x-goog-api-key'], 'relay-key');
  assert.equal(calls[4].headers.Authorization, 'Bearer relay-key');

  // 5. Gemini model listing strips `models/` prefix
  const models = await fetchModelList({ apiFormat: 'gemini_generate_content', url: 'https://generativelanguage.googleapis.com', key: 'AIza-test' });
  assert.deepEqual(models, ['gemini-2.5-flash', 'gemini-2.5-pro']);
});

test('model settings validate apiFormat with backward-compatible default and views include hand-drawn API icons', () => {
  const legacy = { ...defaultModelSettings() };
  delete legacy.apiFormat;
  assert.equal(validateModelSettings(legacy).apiFormat, 'openai_compat');
  for (const format of MODEL_API_FORMATS) {
    assert.equal(validateModelSettings({ ...defaultModelSettings(), apiFormat: format.value }).apiFormat, format.value);
  }
  assert.throws(() => validateModelSettings({ ...defaultModelSettings(), apiFormat: 'unknown_proto' }));

  const modelHtml = modelSettingsView(defaultModelSettings(), { saved: true, refreshing: false });
  assert.match(modelHtml, /data-model-field="apiFormat"/);
  assert.match(modelHtml, /api-icon--model/);
  assert.match(modelApiIcon(), /api-prong/);
  assert.match(imageApiIcon(), /api-palette/);

  const imageHtml = imageSettingsView(defaultImageSettings('novelai'), {
    connectionName: '', artistName: '', connectionSaved: true, refreshing: false, moreOpen: false, advancedOpen: true,
  });
  assert.match(imageHtml, /api-icon--image/);
  assert.match(imageHtml, /data-advanced-tab="precise"/);
  assert.match(imageHtml, /data-precise-host/);
});

test('ToolCall schema declares optional reasoning_chain and retries once on MALFORMED_FUNCTION_CALL', async t => {
  const prevTauri = globalThis.__TAURI_RUNNING__;
  const prevTT = globalThis.__TAURITAVERN__;
  const prevST = globalThis.SillyTavern;
  delete globalThis.__TAURI_RUNNING__;
  delete globalThis.__TAURITAVERN__;
  globalThis.SillyTavern = { getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF-Token': 'st' }) }) };
  t.after(() => {
    if (prevTauri !== undefined) globalThis.__TAURI_RUNNING__ = prevTauri;
    if (prevTT !== undefined) globalThis.__TAURITAVERN__ = prevTT;
    if (prevST === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = prevST;
  });

  // 1. OpenAI-compatible path: schema includes optional reasoning_chain + read-only context_vol_1, and retries MALFORMED_FUNCTION_CALL with tool_choice="auto"
  const compatCalls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : undefined;
    compatCalls.push({ url: String(url), body });
    if (String(url).includes(':streamGenerateContent')) {
      if (body.toolConfig?.functionCallingConfig?.mode === 'ANY') {
        return sseResponse([
          'data: {"candidates":[{"finishReason":"MALFORMED_FUNCTION_CALL"}]}\n\n',
        ]);
      }
      return sseResponse([
        'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"emit_witch_paintbox_plan","args":{"reasoning_chain":"P001｜人数:1女","plan_json":"[{\\"at\\":\\"P001\\"}]"}}}]}}]}\n\n',
      ]);
    }
    if (body.tool_choice === 'required') {
      return sseResponse([
        'data: {"choices":[{"delta":{},"finish_reason":"MALFORMED_FUNCTION_CALL","index":0}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    }
    return sseResponse([
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"reasoning_chain\\":\\"P001｜人数:1女\\",\\"plan_json\\":\\"[{\\\\\\"at\\\\\\":\\\\\\"P001\\\\\\"}]\\"}"}}]},"finish_reason":null,"index":0}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls","index":0}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  });

  const bigMessages = [
    { role: 'system', content: 'A'.repeat(30_000) },
    { role: 'user', content: 'Scene one' },
  ];
  const rCompat = await requestModel(makeSettings({ apiFormat: 'openai_compat', transport: 'toolcall' }), bigMessages);
  assert.equal(rCompat, '[{"at":"P001"}]');
  assert.equal(compatCalls.length, 2);
  assert.equal(compatCalls[0].body.tool_choice, 'required');
  assert.equal(compatCalls[1].body.tool_choice, 'auto');
  const params = compatCalls[0].body.tools[0].function.parameters;
  assert.deepEqual(params.required, ['plan_json']);
  assert.equal(params.properties.reasoning_chain.type, 'string');
  assert.match(params.properties.context_vol_1.description, /do not pass in tool arguments/i);

  // 2. Direct Gemini generateContent path retries mode="ANY" -> mode="AUTO" on MALFORMED_FUNCTION_CALL
  const rGemini = await requestModel(makeSettings({
    apiFormat: 'gemini_generate_content',
    url: 'https://relay.invalid',
    model: 'vertex/gemini-4-carbon',
    transport: 'toolcall',
  }), sampleMessages);
  assert.equal(rGemini, '[{"at":"P001"}]');
  assert.equal(compatCalls.length, 4);
  assert.equal(compatCalls[2].body.toolConfig.functionCallingConfig.mode, 'ANY');
  assert.equal(compatCalls[3].body.toolConfig.functionCallingConfig.mode, 'AUTO');
});
