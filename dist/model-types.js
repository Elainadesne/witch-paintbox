export const MODEL_API_FORMATS = [
    {
        value: 'openai_compat',
        label: 'OpenAI 兼容（/chat/completions）',
        shortLabel: 'OpenAI 兼容',
        placeholder: 'https://api.openai.com/v1',
        hint: '标准聊天补全格式：请求 /chat/completions，拉模型走 /models（只填域名时自动补 /v1）。',
    },
    {
        value: 'openai_responses',
        label: 'OpenAI Responses（/responses）',
        shortLabel: 'OpenAI Responses',
        placeholder: 'https://api.openai.com/v1',
        hint: 'OpenAI Responses 格式：请求 /responses，拉模型走 /models（只填域名时自动补 /v1）。',
    },
    {
        value: 'claude_messages',
        label: 'Claude Messages（/messages）',
        shortLabel: 'Claude Messages',
        placeholder: 'https://api.anthropic.com/v1',
        hint: 'Anthropic 原生消息格式：请求 /messages，拉模型走 /models（只填域名时自动补 /v1）。',
    },
    {
        value: 'gemini_generate_content',
        label: 'Gemini generateContent（原生）',
        shortLabel: 'Gemini generateContent',
        placeholder: 'https://generativelanguage.googleapis.com',
        hint: 'Google 原生生成格式：请求 /models/{模型}:generateContent（流式走 :streamGenerateContent），没写 /v1 或 /v1beta 时自动补 /v1beta。',
    },
    {
        value: 'gemini_interactions',
        label: 'Gemini Interactions（原生）',
        shortLabel: 'Gemini Interactions',
        placeholder: 'https://generativelanguage.googleapis.com',
        hint: 'Google Interactions 格式：请求 /interactions，拉模型走 /models，没写 /v1 或 /v1beta 时自动补 /v1beta。',
    },
];
export function isModelApiFormat(value) {
    return typeof value === 'string' && MODEL_API_FORMATS.some(item => item.value === value);
}
export function modelApiFormatInfo(format) {
    return MODEL_API_FORMATS.find(item => item.value === format) ?? MODEL_API_FORMATS[0];
}
