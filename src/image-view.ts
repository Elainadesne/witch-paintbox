import type { ImageSettings } from './image-settings.js';
import { imageApiIcon } from './api-icons.js';
import { NAI_MODELS, NAI_SAMPLERS, NAI_SCHEDULES, NAI_SIZE_PRESETS } from './novelai.js';
import { getHostStore } from './host-storage.js';
import { getSyncApiKeys } from './host-settings.js';
import { OPENAI_IMAGE_QUALITIES, OPENAI_IMAGE_COMPLEXITIES, OPENAI_IMAGE_26_MODELS, supportsOpenAIImageComplexity, openAIImageComplexityLabel, openAIImageComplexityHint } from './openai-image.js';
import {
  GEMINI_ASPECT_RATIOS, GEMINI_IMAGE_SIZES, GEMINI_MODELS, GROK_ASPECT_RATIOS, GROK_DEFAULT_MODEL, GROK_QUALITIES, GROK_RESOLUTIONS,
  geminiExpectedSize, geminiFixedTier, grokExpectedSize,
} from './aspect-image.js';

export const OPENAI_SIZE_PRESETS = [
  { value: 'portrait', label: '竖图 (1024×1536)', width: 1024, height: 1536 },
  { value: 'landscape', label: '横图 (1536×1024)', width: 1536, height: 1024 },
  { value: 'square', label: '方图 (1024×1024)', width: 1024, height: 1024 },
] as const;

export interface ImageViewState {
  connectionName: string;
  artistName: string;
  connectionSaved: boolean;
  refreshing: boolean;
  /** Whether the folded paper strip with Gemini / Grok is open. */
  moreOpen: boolean;
  /** Whether the 高级功能 drawer (precise reference / vibe transfer) is open. */
  advancedOpen?: boolean;
  /** Active tab inside 高级功能. */
  advancedTab?: 'precise' | 'vibe';
  /** Short badge on 高级功能 button when references are enabled. */
  advancedBadge?: string;
}

const RATIO_NAMES: Record<string, string> = {
  auto: '自动', '1:1': '方图', '2:3': '竖图', '3:2': '横图', '3:4': '微竖', '4:3': '微横', '4:5': '微竖', '5:4': '微横',
  '9:16': '高竖', '16:9': '宽横', '2:1': '宽幅', '1:2': '长幅', '19.5:9': '手机横屏', '9:19.5': '手机竖屏', '20:9': '超宽', '9:20': '超高', '21:9': '电影宽幅', '5:2': '全景',
};
const ratioOptions = (ratios: readonly string[]) => ratios.map(value => ({ value, label: `${value} · ${RATIO_NAMES[value] ?? ''}` }));

function providerSwitch(provider: ImageSettings['provider'], moreOpen: boolean): string {
  const open = moreOpen || provider === 'gemini' || provider === 'grok';
  const tab = (value: string, label: string, extra = '') => `<button type="button" data-action="switch-provider" data-provider="${value}" aria-pressed="${provider === value}"${extra}>${label}</button>`;
  return `<div class="feature-tabs image-provider-switch" role="group" aria-label="生图接口类型" data-more-open="${open}">
      ${tab('novelai', 'NAI')}
      ${tab('openai', 'GPT（OpenAI 兼容）')}
      <button type="button" class="provider-more-toggle" data-action="toggle-more-providers" aria-expanded="${open}" aria-controls="witch-provider-more"${provider === 'gemini' || provider === 'grok' ? ' aria-disabled="true" title="当前正在使用其中的画笔，纸条保持展开"' : ''}>
        <span class="provider-more-label">${open ? '收起' : '更多画笔'}</span><span class="provider-more-fold" aria-hidden="true"></span>
      </button>
      <div class="provider-more-strip" id="witch-provider-more"${open ? '' : ' hidden'}>
        ${tab('gemini', 'Gemini', open ? '' : ' tabindex="-1"')}
        ${tab('grok', 'Grok', open ? '' : ' tabindex="-1"')}
      </div>
    </div>`;
}

function suffixHint(provider: ImageSettings['provider'], protocol: string): string {
  if (provider === 'novelai') return '/ai/generate-image';
  if (provider === 'gemini' && protocol === 'interactions') return '/v1beta/interactions';
  if (provider === 'gemini' && protocol === 'generateContent') return '/v1beta/models/{模型}:generateContent';
  return '/images/generations（仅填域名时补 /v1/images/generations）';
}

export function aspectParameters(settings: ImageSettings): string {
  const gemini = settings.provider === 'gemini';
  if (gemini) {
    const p = settings.geminiParameters;
    const tier = geminiFixedTier(p.model);
    const size = geminiExpectedSize(p.model, p.aspectRatio, p.imageSize);
    return `<div class="parameter-grid aspect-grid">
        <label class="config-field"><span data-size-selection-label>画面比例</span><select data-parameter="aspectRatio">${options(ratioOptions(GEMINI_ASPECT_RATIOS), p.aspectRatio)}</select></label>
        <label class="config-field"><span>分辨率</span><select data-parameter="imageSize"${tier ? ' disabled' : ''}>${options(GEMINI_IMAGE_SIZES.map(value => ({ value, label: value })), tier === 'omit' ? '1K' : tier ?? p.imageSize)}</select></label>
      </div>
      <p class="config-status" data-aspect-hint>大概会出 ${size.width} × ${size.height}${tier ? '（这个模型只认默认档位）' : ''}，具体大小看接口传回来的成图。</p>`;
  }
  const p = settings.grokParameters;
  const size = grokExpectedSize(p.aspectRatio, p.resolution);
  return `<div class="parameter-grid aspect-grid">
        <label class="config-field"><span data-size-selection-label>画面比例</span><select data-parameter="aspectRatio">${options(ratioOptions(GROK_ASPECT_RATIOS), p.aspectRatio)}</select></label>
        <label class="config-field"><span>分辨率</span><select data-parameter="resolution">${options(GROK_RESOLUTIONS.map(value => ({ value, label: value.toUpperCase() })), p.resolution)}</select></label>
        <label class="config-field"><span>生成质量</span><select data-parameter="quality">${options(GROK_QUALITIES.map(value => ({ value, label: value === 'auto' ? '自动 · auto' : value })), p.quality)}</select></label>
      </div>
      <p class="config-status" data-aspect-hint>长边大概 ${Math.max(size.width, size.height)} 像素${p.protocol === 'openai' ? '（走兼容协议时会自动把比例换算成 size 发过去）' : ''}，具体大小看返回成图。</p>`;
}

function escape(value: string | number): string {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}

function options(items: readonly { value: string; label: string }[], selected: string): string {
  return items.map(item => `<option value="${escape(item.value)}"${item.value === selected ? ' selected' : ''}>${escape(item.label)}</option>`).join('');
}

function numberField(name: string, label: string, value: number, min: number, max: number, step = 1, title = ''): string {
  return `<label class="config-field"${title ? ` title="${escape(title)}"` : ''}>
    <span>${label}</span><input type="number" data-parameter="${name}" value="${escape(value)}" min="${min}" max="${max}" step="${step}" required>
  </label>`;
}

export function imageSettingsView(settings: ImageSettings, state: ImageViewState): string {
  const { connection, parameters } = settings;
  const kind = settings.provider;
  const aspect = kind === 'gemini' || kind === 'grok';
  const openai = kind === 'openai';
  const natural = kind !== 'novelai';
  const protocol = kind === 'gemini' ? settings.geminiParameters.protocol : kind === 'grok' ? settings.grokParameters.protocol : '';
  const modelValue = kind === 'gemini' ? settings.geminiParameters.model : kind === 'grok' ? settings.grokParameters.model : settings.openaiParameters.model;
  const suggested = kind === 'gemini' ? [...GEMINI_MODELS] : kind === 'grok' ? [GROK_DEFAULT_MODEL] : openai ? [...OPENAI_IMAGE_26_MODELS] : [];
  const modelList = [...new Set([...suggested, ...settings.models])];
  const serviceName = { novelai: 'NAI', openai: 'GPT 生图服务', gemini: 'Gemini', grok: 'Grok' }[kind];
  const dimensions = openai ? settings.openaiParameters : parameters;
  const sizePresets = openai ? OPENAI_SIZE_PRESETS : NAI_SIZE_PRESETS;
  const sizePreset = sizePresets.find(item => item.width === dimensions.width && item.height === dimensions.height)?.value ?? 'custom';
  return `<div class="image-settings">
    <header class="api-page-banner api-page-banner--image">
      <span class="api-banner-emblem">${imageApiIcon('api-icon api-icon--image api-icon--banner')}</span>
      <div class="api-banner-copy"><p class="eyebrow">画笔与颜料</p><h2>生图 API</h2><p>接上你的画图接口、画幅参数、高级参考和画师串。</p></div>
    </header>
    ${providerSwitch(kind, state.moreOpen)}
    <section class="config-section" aria-labelledby="connection-heading">
      <header class="section-heading"><span class="section-index" aria-hidden="true">01</span>
        <h2 class="section-title" id="connection-heading">密钥配置</h2><p class="section-description">选一家你要用的生图服务，填完会自动存成一条连接。</p></header>
      <div class="connection-fields">
        ${aspect ? `<label class="config-field channel-field"><span>接口协议</span>
          <select data-parameter="protocol">${options(kind === 'gemini'
            ? [{ value: 'interactions', label: 'Interactions（官方，推荐）' }, { value: 'generateContent', label: 'generateContent（原生 / 中转）' }, { value: 'openai', label: 'OpenAI 兼容（中转站）' }]
            : [{ value: 'xai', label: 'xAI 原生（官方，推荐）' }, { value: 'openai', label: 'OpenAI 兼容（中转站）' }], protocol)}</select>
        </label>` : ''}
        <label class="config-field channel-field"><span>渠道</span>
          <select data-connection="channel">${options([{ value: 'official', label: '官方' }, { value: 'custom', label: '自定义' }], connection.channel)}</select>
        </label>
        <div data-custom-url${connection.channel === 'custom' ? '' : ' hidden'}>
          <label class="config-field"><span>服务 URL</span>
            <input type="url" data-connection="url" value="${escape(connection.url)}" placeholder="请输入 URL" maxlength="8192" autocomplete="off" spellcheck="false">
          </label>
          <div class="parameter-toggles"><label><input type="checkbox" data-connection="appendSuffix" aria-describedby="image-url-hint"${connection.appendSuffix ? ' checked' : ''}>自动拼接接口后缀</label></div>
          <p class="config-status" id="image-url-hint">勾上的话会自动补全 ${suffixHint(kind, protocol)}（填过就不重复加）；关掉就会一字不改按你写的完整 URL 去请求。</p>
        </div>
      </div>
      <div class="credential-line" data-saved="${state.connectionSaved}">
        <details class="connection-box">
          <summary>配置</summary>
          <div class="connection-drawer">
            <label class="config-field"><span>已存配置</span>
              <select data-field="connectionProfile"><option value="">新配置</option>${options(settings.connectionProfiles.map(item => ({ value: item.id, label: item.name })), settings.activeConnectionId)}</select>
            </label>
            <label class="config-field"><span>配置名称</span>
              <input type="text" data-field="connectionName" value="${escape(state.connectionName)}" maxlength="128" autocomplete="off">
            </label>
          </div>
        </details>
        <label class="key-field"><span>密钥</span><input type="password" data-connection="key" value="${escape(connection.key)}" maxlength="16384" autocomplete="off" spellcheck="false" autocapitalize="off"></label>
        <button type="button" class="text-button key-toggle" data-action="toggle-key" aria-pressed="false">显示</button>
      </div>
      <p class="config-status" data-connection-status role="status">${getHostStore()
        ? `${state.connectionSaved ? '已经自动存进 TT 扩展数据里了。' : '填完就会自动存进 TT 扩展数据。'}${getSyncApiKeys() ? '（密钥也会同步）' : '（密钥只留在这台设备上）'}`
        : state.connectionSaved ? '已经自动存在这台浏览器里了。' : '填完就会自动存在这台浏览器里。'}</p>
    </section>

    <section class="config-section" aria-labelledby="parameters-heading">
      <header class="section-heading"><span class="section-index" aria-hidden="true">02</span>
        <h2 class="section-title" id="parameters-heading">生图配置</h2><p class="section-description">${aspect ? '挑好或填上模型名，再定画面比例和分辨率。' : openai ? '挑好或填上模型名，再定画幅和出图质量。' : '选好要用的模型，再定画幅和采样参数。'}</p></header>
      ${natural ? `<div class="model-choice-line">
        <label class="config-field prominent-field"><span>生图模型</span>
          <input type="text" data-parameter="model" value="${escape(modelValue)}" list="witch-image-model-options" maxlength="512" placeholder="选择或填写生图模型名称" autocomplete="off" spellcheck="false">
          <datalist id="witch-image-model-options">${modelList.map(model => `<option value="${escape(model)}"></option>`).join('')}</datalist>
        </label>
        <button type="button" class="text-button" data-action="refresh-models"${state.refreshing ? ' disabled' : ''}>${state.refreshing ? '刷新中…' : '刷新列表'}</button>
      </div><p class="config-status" data-model-list-status role="status"></p>${openai ? '<p class="config-status">GPT Image 2.6 Flare / Sunburst 可以直接手填。列表里列出来的未必你这个渠道都开通了，真能用哪个看对面接口。</p>' : ''}`
        : `<label class="config-field prominent-field"><span>生图模型</span><select data-parameter="model">${options(NAI_MODELS, parameters.model)}</select></label>
        <p class="config-status" data-medium-effort-hint${parameters.model === 'nai-diffusion-5-full-medium' ? '' : ' hidden'}>性能版能省大概 42% 点数：步数锁 14、采样器锁 Euler Ancestral，不吃引导重缩放；负面词统一走官方 Heavy 预设（含 multiple views 与 screentone），你写的自定义负面不会发出去。画多格漫画时建议切回 V5 Full 或 V5 Curated；真想避开某些元素，可在正面提示词里用负权重，比如 -3::hat::。</p>`}
      <div class="parameter-group"><h3 class="subsection-title">画幅</h3>
        <div class="feature-tabs image-size-switch" aria-label="画幅选择方式">
          <button type="button" data-action="select-size-mode" data-size-mode="fixed" aria-pressed="true">固定画幅</button>
          <button type="button" data-action="select-size-mode" data-size-mode="ai" aria-pressed="false">AI 动态画幅</button>
        </div>
        <p class="config-status" data-size-mode-status role="status"></p>
        ${aspect ? `<div data-aspect-block>${aspectParameters(settings)}</div>` : `<div class="parameter-grid">
        <label class="config-field"><span data-size-selection-label>预设尺寸</span><select data-field="sizePreset">${options([...sizePresets, { value: 'custom', label: '自定义' }], sizePreset)}</select></label>
        ${numberField('width', '宽度', dimensions.width, 64, 4096, openai ? 16 : 64, `画面宽度（像素），得是 ${openai ? 16 : 64} 的倍数。`)}
        ${numberField('height', '高度', dimensions.height, 64, 4096, openai ? 16 : 64, `画面高度（像素），得是 ${openai ? 16 : 64} 的倍数。`)}
      </div>`}</div>
      ${aspect ? '' : openai ? `<div class="parameter-group"><h3 class="subsection-title">质量与规划</h3>
        <label class="config-field"><span>生成质量</span><select data-parameter="quality">${options(OPENAI_IMAGE_QUALITIES.map(value => ({ value, label: value === 'auto' ? '自动 · auto' : value })), settings.openaiParameters.quality)}</select></label>
        <label class="config-field"><span>规划深度 · complexity</span><select data-parameter="complexity" aria-describedby="image-complexity-hint"${supportsOpenAIImageComplexity(modelValue) ? '' : ' disabled'}>${options(OPENAI_IMAGE_COMPLEXITIES.map(value => ({ value, label: openAIImageComplexityLabel(value) })), settings.openaiParameters.complexity)}</select></label>
        <p class="config-status" id="image-complexity-hint" data-complexity-hint>${openAIImageComplexityHint(modelValue)}</p>
        <p class="config-status">能用什么尺寸和质量档位，看你选的模型和对面接口支不支持；这里每次出一张静态 PNG。</p>
      </div>` : `<div class="parameter-group"><h3 class="subsection-title">采样</h3><div class="parameter-grid sampling-grid">
        ${numberField('steps', '步数', parameters.steps, 1, 50, 1, '绘制时的采样步数。')}
        ${numberField('scale', '提示词引导强度', parameters.scale, 0, 100, 0.1, '控制成图有多听提示词的话（CFG Scale）。')}
        <label class="config-field"><span>采样器</span><select data-parameter="sampler">${options(NAI_SAMPLERS, parameters.sampler)}</select></label>
        ${numberField('seed', '随机种子', parameters.seed, -1, 4294967295, 1, '填 -1 就是每次随缘开新种子。')}
      </div></div>
      <details class="advanced-parameters">
        <summary>更多参数</summary>
        <div class="parameter-grid">
          <label class="config-field"><span>噪声调度</span><select data-parameter="noiseSchedule">${options(NAI_SCHEDULES, parameters.noiseSchedule)}</select></label>
          ${numberField('cfgRescale', '引导重缩放', parameters.cfgRescale, 0, 1, 0.01, 'CFG Rescale，拉高引导强度后用来压过曝和色彩炸裂的。')}
          <div class="parameter-toggles">
            <label><input type="checkbox" data-parameter="sm"${parameters.sm ? ' checked' : ''}>SMEA</label>
            <label><input type="checkbox" data-parameter="smDyn"${parameters.smDyn ? ' checked' : ''}>SMEA DYN</label>
          </div>
        </div>
      </details>`}
      ${natural ? `<div class="parameter-toggles reference-toggle"><label><input type="checkbox" data-field="referenceImages"${settings.referenceImages ? ' checked' : ''}>发送角色参考图</label></div>
      <p class="config-status">提示词里点到的角色存了角色图（或那套衣服配了图），就一起发过去当参考。官方文档写的上限：Gemini 3 Pro 5 张、3.1 Flash 4 张、Grok 5 张；GPT 这边画匣最多带 8 张。中转站不收图就关掉这个开关；开着被拒时会直接报错，不会悄悄改成纯文字画。</p>` : ''}
      <p class="config-status" data-settings-status role="status"></p>
    </section>

    ${natural ? '' : (() => {
      const tab = state.advancedTab ?? (parameters.model.startsWith('nai-diffusion-5') || parameters.model.startsWith('nai-diffusion-4-5') ? 'precise' : 'vibe');
      const isPrecise = tab === 'precise';
      return `<div class="advanced-features" data-open="${Boolean(state.advancedOpen)}">
      <div class="advanced-toggle-line"><button type="button" class="advanced-toggle" data-action="toggle-advanced" aria-expanded="${Boolean(state.advancedOpen)}" aria-controls="witch-advanced-panel">
        <span>高级功能</span>${state.advancedBadge ? `<small class="advanced-badge" data-advanced-badge>${escape(state.advancedBadge)}</small>` : '<small class="advanced-badge" data-advanced-badge hidden></small>'}<span class="advanced-chevron" aria-hidden="true"></span></button></div>
      <section class="config-section advanced-panel" id="witch-advanced-panel" aria-labelledby="advanced-heading"${state.advancedOpen ? '' : ' hidden'}>
        <div class="feature-tabs advanced-tabs" role="tablist" aria-label="NAI 高级参考模式">
          <button type="button" role="tab" data-action="switch-advanced-tab" data-advanced-tab="precise" aria-selected="${isPrecise}" aria-pressed="${isPrecise}">精准参考 · V5 / V4.5</button>
          <button type="button" role="tab" data-action="switch-advanced-tab" data-advanced-tab="vibe" aria-selected="${!isPrecise}" aria-pressed="${!isPrecise}">氛围参考 · V4.5 / V4 / V3</button>
        </div>
        <header class="section-heading"><span class="section-index" aria-hidden="true">✦</span>
          <h2 class="section-title" id="advanced-heading">${isPrecise ? '精准参考' : '氛围参考'}</h2>
          <p class="section-description">${isPrecise
            ? '用参考图精准锁定角色外貌、画风或服装（NAI Precise Reference，V5 支持角色 / 画风 / 服装与保持原服装）。'
            : '塞几张参考图进来，让成图的画风、色调和笔触往它那儿靠（NAI Vibe Transfer）。'}</p></header>
        <div data-precise-host${isPrecise ? '' : ' hidden'}></div>
        <div data-vibe-host${isPrecise ? ' hidden' : ''}></div>
      </section>
    </div>`;
    })()}
    <section class="config-section" aria-labelledby="artist-heading">
      <header class="section-heading"><span class="section-index" aria-hidden="true">03</span>
        <h2 class="section-title" id="artist-heading">画师工坊</h2><p class="section-description">${natural ? '存几套常用的画风描述，出图时自动拼到每个场景前面。' : '定好常用的画师串和底线负面词，每次画图都会自动拼上去。'}</p></header>
      <div class="artist-fields">
        <label class="config-field"><span>正面提示词</span><textarea data-field="positive" rows="3" maxlength="65536" spellcheck="false">${escape(settings.positive)}</textarea></label>
        ${natural ? `<p class="config-status">${serviceName.replace(' 生图服务', '')} 这边没有单独的负面框，不想画出来的东西直接用自然语言写在预设或正面词里就行。</p>`
          : `<label class="config-field"><span>负面提示词</span><textarea data-field="negative" rows="3" maxlength="65536" spellcheck="false">${escape(settings.negative)}</textarea></label>
        <details class="advanced-parameters">
          <summary>漫画分镜适配（仅漫画 / 文字场景生效）</summary>
          <div class="parameter-toggles">
            <label><input type="checkbox" data-field="comicStripConflictingNegative"${settings.comicStripConflictingNegative ? ' checked' : ''}>自动剔除冲突负面词（如 multiple views、text、speech bubble、comic、screentone）</label>
          </div>
          <div class="parameter-grid">
            <label class="config-field"><span>漫画时画师串权重</span><input type="number" data-field="comicArtistWeight" min="0" max="1" step="0.05" inputmode="decimal" value="${settings.comicArtistWeight}" title="1 为原样发送；0.5～0.7 柔化画师构图防压分镜；0 为画漫画时跳过画师串。"></label>
          </div>
          <p class="config-status">普通单图完全不受影响。仅当提示词包含漫画、分镜、气泡或 Text: 时自动生效，同时支持在角色分栏开头用 @(0.25,0.25) 或 @(A1) 指定 NAI 坐标，并自动将画师串拼在 Text: 之前。</p>
        </details>`}
      </div>
      <div class="artist-presets">
        <label class="config-field"><span>画师配置</span><select data-field="artistPreset"><option value="">草稿</option>${options(settings.artists.map(item => ({ value: item.id, label: item.name })), settings.activeArtistId)}</select></label>
        <label class="config-field"><span>配置名称</span><input type="text" data-field="artistName" value="${escape(state.artistName)}" maxlength="128" autocomplete="off"></label>
      </div>
      <div class="artist-actions">
        <button type="button" class="text-button" data-action="save-artist">保存</button>
        <button type="button" class="text-button" data-action="update-artist"${settings.activeArtistId ? '' : ' disabled'}>更新</button>
        <button type="button" class="text-button" data-action="delete-artist"${settings.activeArtistId ? '' : ' disabled'}>删除</button>
      </div>
      <p class="config-status" data-artist-status role="status"></p>
    </section>

    <section class="generation-area" aria-label="生成图片">
      <button type="button" class="generation-trigger" data-action="generate">
        <strong>点击生成图片</strong><span>使用当前配置连接 ${serviceName}</span>
      </button>
      <div data-output></div>
      <div class="generation-actions"><button type="button" class="text-button" data-action="cancel-generation" hidden>取消等待</button></div>
      <p class="config-status" data-generation-status role="status"></p>
    </section>
  </div>`;
}
