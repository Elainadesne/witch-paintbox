import { createSettingsStorage } from './host-settings.js';
import { IMAGE_PROVIDERS, loadImageSettings, type ImageProvider } from './image-settings.js';
import { isModelApiFormat, type ModelApiFormat, type ModelApiSettings, type ModelMessage } from './model-types.js';
import { validatePresetGroups, validatePresetSchemes, type PresetGroup, type PresetScheme } from './preset-groups.js';
import { applyImageSizeMode, normalizeSizeProtocolEntries, sameSizeProtocolEntries, selectImageSizeMode, type ImageSizeSelection } from './image-size-mode.js';

export const MAX_PRESET_ENTRIES = 10_000;

export interface PromptEntry extends ModelMessage {
  id: string;
  name: string;
  enabled: boolean;
  marker?: boolean;
}

export interface ModelSettings extends ModelApiSettings {
  presetProvider: ImageProvider;
  models: string[];
  head: PromptEntry[];
  tail: PromptEntry[];
  enabledLayers: string[];
  presetName: string;
  parseImageMarkers: boolean;
  hideImageContext: boolean;
  promptOrder: string[];
  worldbookSource: 'uploads';
  worldbooks: { name: string; entries: string[]; source?: 'tavern' }[];
  /** Author/player panel layout; empty means group by separator entries. */
  groups: PresetGroup[];
  schemes: PresetScheme[];
}

export type ModelPresetSettings = Pick<ModelSettings,
  'head' | 'tail' | 'enabledLayers' | 'presetName' | 'promptOrder' | 'worldbookSource' | 'worldbooks' | 'groups' | 'schemes'>;
export type ModelSharedSettings = ModelApiSettings & Pick<ModelSettings, 'models' | 'parseImageMarkers' | 'hideImageContext'>;
export interface AllModelSettings {
  version: 2;
  api: ModelSharedSettings;
  presets: Record<ImageProvider, ModelPresetSettings>;
}

const storageKey = 'witch-paintbox:model-settings:v1';
export const builtinLayerIds = ['worldbook', 'anchors'];

export function createPromptOrder(head: PromptEntry[], tail: PromptEntry[], layers: string[] = builtinLayerIds): string[] {
  return [...head.map(entry => `prompt:${entry.id}`), ...layers.map(id => `layer:${id}`), 'input', ...tail.map(entry => `prompt:${entry.id}`)];
}

export function defaultModelSettings(presetProvider: ImageProvider = 'novelai'): ModelSettings {
  return {
    presetProvider, mode: 'tavern', apiFormat: 'openai_compat', url: '', key: '', model: '', models: [],
    maxTokens: 2048, temperature: 1, transport: 'compatible',
    head: [], tail: [], enabledLayers: [...builtinLayerIds], presetName: '', parseImageMarkers: true,
    hideImageContext: true, promptOrder: createPromptOrder([], []), worldbookSource: 'uploads', worldbooks: [], groups: [], schemes: [],
  };
}

function invalid(): never { throw new Error('模型配置这一块格式不对，检查下填的内容。'); }

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) invalid();
  return value;
}

function number(value: unknown, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max
    || (integer && !Number.isInteger(value))) invalid();
  return value;
}

function stringList(value: unknown, max: number): string[] {
  if (!Array.isArray(value) || value.length > max) invalid();
  const items = value.map(item => text(item, 512));
  if (items.some(item => !item.trim()) || new Set(items).size !== items.length) invalid();
  return items;
}

function entries(value: unknown): PromptEntry[] {
  if (!Array.isArray(value) || value.length > MAX_PRESET_ENTRIES) invalid();
  const items = value.map(raw => {
    const entry = record(raw);
    if (!['system', 'user', 'assistant'].includes(String(entry.role)) || typeof entry.enabled !== 'boolean') invalid();
    const id = text(entry.id, 128);
    if (!id.trim()) invalid();
    if (entry.marker !== undefined && typeof entry.marker !== 'boolean') invalid();
    if (entry.marker && entry.enabled) invalid();
    return {
      id, name: entry.name === undefined ? id : text(entry.name, 256),
      role: entry.role as ModelMessage['role'], content: text(entry.content, 65_536), enabled: entry.enabled,
      ...(entry.marker ? { marker: true } : {}),
    };
  });
  if (new Set(items.map(item => item.id)).size !== items.length) invalid();
  return items;
}

export function validateModelSettings(value: unknown): ModelSettings {
  const source = record(value);
  if (source.presetProvider !== undefined && !IMAGE_PROVIDERS.includes(source.presetProvider as ImageProvider)) invalid();
  if (source.mode !== 'tavern' && source.mode !== 'custom') invalid();
  const apiFormat: ModelApiFormat = source.apiFormat === undefined ? 'openai_compat' : isModelApiFormat(source.apiFormat) ? source.apiFormat : invalid();
  if (source.transport !== 'nonstream' && source.transport !== 'stream' && source.transport !== 'compatible' && source.transport !== 'toolcall') invalid();
  if (source.parseImageMarkers !== undefined && typeof source.parseImageMarkers !== 'boolean') invalid();
  if (source.hideImageContext !== undefined && typeof source.hideImageContext !== 'boolean') invalid();
  const head = entries(source.head);
  const tail = entries(source.tail);
  const all = [...head, ...tail];
  if (all.length > MAX_PRESET_ENTRIES || new Set(all.map(entry => entry.id)).size !== all.length) invalid();
  const legacyLayers = stringList(source.enabledLayers, 100);
  const enabledLayers = source.promptOrder === undefined ? [...new Set([...legacyLayers, ...builtinLayerIds])] : legacyLayers;
  const promptOrder = source.promptOrder === undefined
    ? createPromptOrder(head, tail, enabledLayers)
    : stringList(source.promptOrder, MAX_PRESET_ENTRIES + 101);
  const promptKeys = new Set(all.map(entry => `prompt:${entry.id}`));
  const orderKeys = new Set(promptOrder);
  if (promptOrder.filter(key => key === 'input').length !== 1
    || [...promptKeys].some(key => !orderKeys.has(key))
    || enabledLayers.some(id => !orderKeys.has(`layer:${id}`))
    || promptOrder.some(key => key !== 'input' && !promptKeys.has(key) && !/^layer:[a-z0-9][a-z0-9._-]{0,127}$/i.test(key))) invalid();
  if (source.worldbookSource !== undefined && source.worldbookSource !== 'uploads') invalid();
  // Native Tavern selections from the previous version must never match an uploaded book by accident.
  const books = source.worldbookSource === 'uploads' ? source.worldbooks ?? [] : [];
  if (!Array.isArray(books) || books.length > 100) invalid();
  const worldbooks = books.map(raw => {
    const book = record(raw);
    const name = text(book.name, 512);
    if (!name.trim()) invalid();
    if (book.source !== undefined && book.source !== 'uploads' && book.source !== 'tavern') invalid();
    return { name, entries: stringList(book.entries, 10_000), ...(book.source === 'tavern' ? { source: 'tavern' as const } : {}) };
  });
  // A Tavern book and an uploaded book may carry the same name; they are different mounts.
  if (new Set(worldbooks.map(book => `${book.source ?? 'uploads'}:${book.name}`)).size !== worldbooks.length) invalid();
  // Removed entries simply drop out of their groups and schemes.
  const ids = new Set(all.map(entry => entry.id));
  const groups = validatePresetGroups(source.groups, MAX_PRESET_ENTRIES).map(group => ({ ...group, itemIds: group.itemIds.filter(id => ids.has(id)) }));
  const schemes = validatePresetSchemes(source.schemes, MAX_PRESET_ENTRIES).map(scheme => ({ ...scheme,
    enabledMap: Object.fromEntries(Object.entries(scheme.enabledMap).filter(([id]) => ids.has(id))) }));
  return normalizeSizeProtocolEntries<ModelSettings>({
    presetProvider: (source.presetProvider as ImageProvider | undefined) ?? 'novelai',
    mode: source.mode, apiFormat, url: text(source.url, 8192), key: text(source.key, 16_384),
    model: text(source.model, 512), models: stringList(source.models, 10_000),
    maxTokens: number(source.maxTokens, 1, 65_536, true), temperature: number(source.temperature, 0, 2),
    transport: source.transport, head, tail,
    enabledLayers, promptOrder, worldbookSource: 'uploads', worldbooks, groups, schemes,
    presetName: source.presetName === undefined ? '' : text(source.presetName, 256),
    parseImageMarkers: source.parseImageMarkers === undefined ? true : source.parseImageMarkers,
    hideImageContext: source.hideImageContext === undefined ? true : source.hideImageContext,
  });
}

export function modelPresetSettings(settings: ModelSettings): ModelPresetSettings {
  const { head, tail, enabledLayers, presetName, promptOrder, worldbookSource, worldbooks, groups, schemes } = settings;
  return structuredClone({ head, tail, enabledLayers, presetName, promptOrder, worldbookSource, worldbooks, groups, schemes });
}

export function modelSharedSettings(settings: ModelSettings): ModelSharedSettings {
  const { mode, apiFormat, url, key, model, models, maxTokens, temperature, transport, parseImageMarkers, hideImageContext } = settings;
  return structuredClone({ mode, apiFormat, url, key, model, models, maxTokens, temperature, transport, parseImageMarkers, hideImageContext });
}

function defaultAllModelSettings(): AllModelSettings {
  return {
    version: 2,
    api: modelSharedSettings(defaultModelSettings()),
    presets: Object.fromEntries(IMAGE_PROVIDERS.map(provider => [provider, modelPresetSettings(defaultModelSettings(provider))])) as Record<ImageProvider, ModelPresetSettings>,
  };
}

export function validateAllModelSettings(value: unknown): AllModelSettings {
  const source = record(value);
  if (source.version === undefined) {
    // Every pre-provider record belongs to the original NovelAI preset.
    const legacy = validateModelSettings(source);
    return { ...defaultAllModelSettings(), api: modelSharedSettings(legacy), presets: {
      ...defaultAllModelSettings().presets, novelai: modelPresetSettings(legacy),
    } };
  }
  if (source.version !== 2) invalid();
  const api = record(source.api), presets = record(source.presets);
  const parsed = {} as Record<ImageProvider, ModelPresetSettings>;
  let shared: ModelSharedSettings | null = null;
  for (const provider of IMAGE_PROVIDERS) {
    // Gemini and Grok write natural-language prompts like GPT: start from the GPT preset when missing.
    const raw = presets[provider] ?? (provider === 'gemini' || provider === 'grok' ? presets.openai : undefined);
    const value = validateModelSettings({ ...record(raw), ...api, presetProvider: provider });
    parsed[provider] = modelPresetSettings(value);
    shared ??= modelSharedSettings(value);
  }
  return { version: 2, api: shared!, presets: parsed };
}

const settingsStorage = createSettingsStorage<AllModelSettings>({
  localKey: storageKey, hostKey: 'model-settings-v1', label: '模型配置', preferIndexedDb: true,
  defaults: defaultAllModelSettings, validate: validateAllModelSettings,
  stripKeys(value) { value.api.key = ''; return value; },
  restoreKeys(value, local) {
    value.api.key = value.api.mode === local.api.mode && value.api.url === local.api.url ? local.api.key : '';
    return value;
  },
  changed() { window.dispatchEvent(new Event('witch-paintbox:model-settings-changed')); },
});

export function loadAllModelSettings(): AllModelSettings { return settingsStorage.load(); }
export function saveAllModelSettings(value: unknown): Promise<void> { return settingsStorage.save(validateAllModelSettings(value)); }
export function loadModelSettings(provider: ImageProvider = loadImageSettings().provider): ModelSettings {
  const value = loadAllModelSettings();
  return validateModelSettings({ ...value.api, ...value.presets[provider], presetProvider: provider });
}
export function hasSavedModelSettings(): boolean { return settingsStorage.hasSaved(); }

/** A deleted book must disappear from both provider presets. */
/** Only the plugin library's book is gone; a Tavern book with the same name stays mounted. */
export async function detachStoredWorldbook(name: string): Promise<void> {
  if (!hasSavedModelSettings()) return;
  await settingsStorage.update(settings => {
    for (const provider of IMAGE_PROVIDERS) {
      settings.presets[provider].worldbooks = settings.presets[provider].worldbooks.filter(book => book.name !== name || book.source === 'tavern');
    }
    return settings;
  });
}

export function saveModelSettings(settings: ModelSettings): Promise<void> {
  const value = validateModelSettings(settings);
  return settingsStorage.update(current => ({
    version: 2,
    api: modelSharedSettings(value),
    presets: { ...current.presets, [value.presetProvider]: modelPresetSettings(value) },
  }));
}

let pendingImageSizeModeSaves = 0;

export function isImageSizeModeSaving(): boolean { return pendingImageSizeModeSaves > 0; }

/** Persist only protocol enablement, so changing image size mode never saves unrelated drafts. */
export async function saveImageSizeMode(provider: ImageProvider, mode: ImageSizeSelection, expected?: Pick<ModelSettings, 'head' | 'tail'>): Promise<void> {
  const snapshot = expected ? structuredClone(expected) : undefined;
  pendingImageSizeModeSaves++;
  window.dispatchEvent(new Event('witch-paintbox:image-size-mode-saving'));
  try {
    await settingsStorage.update(current => {
      const preset = current.presets[provider];
      if (snapshot && !sameSizeProtocolEntries(preset, snapshot)) {
        throw new Error('画幅协议条目刚刚变过还没稳下来，先等预设存好再继续。');
      }
      return {
        ...current,
        presets: { ...current.presets, [provider]: mode === null ? applyImageSizeMode(preset, null) : selectImageSizeMode(preset, mode) },
      };
    });
    window.dispatchEvent(new CustomEvent('witch-paintbox:image-size-mode-changed', { detail: { provider, mode } }));
  } finally {
    pendingImageSizeModeSaves--;
    window.dispatchEvent(new Event('witch-paintbox:image-size-mode-saving'));
  }
}
