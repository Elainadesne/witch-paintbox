import { MAX_PRESET_ENTRIES, type PromptEntry } from './model-settings.js';
import { presetMacroWarnings } from './preset-macros.js';
import { extractPresetPanel, type PresetGroup, type PresetScheme } from './preset-groups.js';

export const MAX_PRESET_BYTES = 2 * 1024 * 1024;
export { MAX_PRESET_ENTRIES };

export interface ImportedModelPreset {
  presetName: string;
  head: PromptEntry[];
  tail: PromptEntry[];
  groups: PresetGroup[];
  schemes: PresetScheme[];
  warnings: string[];
}

interface ImportedEntry {
  entry: PromptEntry;
  section?: 'head' | 'tail';
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('预设里有块内容格式不对劲。');
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.length > max) throw new Error(`${label}格式不对，或者太长装不下了。`);
  return value;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_PRESET_ENTRIES) throw new Error(`预设列表格式不对，或者条目超过 ${MAX_PRESET_ENTRIES} 条上限了。`);
  return value;
}

function parseEntry(value: unknown, index: number, warnings: string[]): ImportedEntry {
  const item = record(value);
  const id = text(item.identifier !== undefined ? item.identifier : item.id !== undefined ? item.id : `entry-${index + 1}`, '条目标识', 128);
  if (!id.trim()) throw new Error('有个条目的标识写空了。');
  const name = item.name === undefined ? id : text(item.name, '条目名称', 256);
  if (item.marker !== undefined && typeof item.marker !== 'boolean') throw new Error('条目的占位标记字段格式不对。');
  if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw new Error('条目的开关状态字段格式不对。');
  const marker = item.marker === true;
  const role = item.role === undefined && marker ? 'system' : item.role;
  if (role !== 'system' && role !== 'user' && role !== 'assistant') throw new Error(`“${name}”的角色写法画匣认不出来，没导进来。`);
  const content = item.content === undefined && marker ? '' : text(item.content, '条目正文', 65_536);
  if (item.section !== undefined && item.section !== 'head' && item.section !== 'tail') throw new Error(`“${name}”写的头尾区段不对劲。`);
  if (marker) warnings.push(`“${name}”是酒馆占位标记，先原样留着并关掉，不会发出去。`);
  warnings.push(...presetMacroWarnings(content, name));
  return {
    entry: { id, name, role, content, enabled: !marker && item.enabled !== false, ...(marker ? { marker: true } : {}) },
    section: item.section,
  };
}

function unique(entries: ImportedEntry[]): void {
  if (entries.length > MAX_PRESET_ENTRIES) throw new Error(`预设太多啦，最多只支持 ${MAX_PRESET_ENTRIES} 条。`);
  if (new Set(entries.map(item => item.entry.id)).size !== entries.length) throw new Error('这份预设里有条目标识写重了，没导进来。');
}

function orderEntries(entries: ImportedEntry[], value: unknown, warnings: string[]): ImportedEntry[] {
  if (value === undefined) return entries;
  if (!Array.isArray(value) || value.length > MAX_PRESET_ENTRIES) throw new Error('这份预设的 prompt_order 排序表格式不对。');
  const groups = value.map(raw => {
    const group = record(raw);
    list(group.order);
    return group;
  });
  const group = groups.find(item => item.character_id === 100001) ?? groups[0];
  if (!group) return entries;
  if (groups.length > 1) warnings.push('排序表选了默认角色（100001）那组，没有的话就按第一组走。');
  const byId = new Map(entries.map(item => [item.entry.id, item]));
  const seen = new Set<string>();
  const ordered = list(group.order).map(raw => {
    const row = record(raw);
    const id = text(row.identifier !== undefined ? row.identifier : row.id, '排序标识', 128);
    if (seen.has(id)) throw new Error('排序表里有两个一模一样的条目标识，没导进来。');
    const item = byId.get(id);
    if (!item) throw new Error('排序表里点名了一个不存在的条目，没导进来。');
    if (row.enabled !== undefined && typeof row.enabled !== 'boolean') throw new Error('排序表里的开关状态格式不对。');
    seen.add(id);
    return { ...item, entry: { ...item.entry, enabled: !item.entry.marker && (row.enabled === undefined ? item.entry.enabled : row.enabled) } };
  });
  for (const item of entries) {
    if (seen.has(item.entry.id)) continue;
    warnings.push(`“${item.entry.name}”没写进排序表里，先塞到最后并关掉了。`);
    ordered.push({ ...item, entry: { ...item.entry, enabled: false } });
  }
  return ordered;
}

export function importModelPreset(source: string, fallbackName: string): ImportedModelPreset {
  if (source.length > MAX_PRESET_BYTES || new TextEncoder().encode(source).byteLength > MAX_PRESET_BYTES) {
    throw new Error('预设文件太大了，得在 2 MiB 以内。');
  }
  let decoded: unknown;
  try { decoded = JSON.parse(source.replace(/^\uFEFF/, '')); }
  catch { throw new Error('这个文件不是合法的 JSON，是不是下坏了？'); }
  const raw = record(decoded);
  const warnings: string[] = [];
  const givenName = raw.name !== undefined ? raw.name : raw.presetName;
  const presetName = givenName === undefined ? fallbackName.slice(0, 256) : text(givenName, '预设名称', 256);
  let head: ImportedEntry[];
  let tail: ImportedEntry[];
  if (raw.head !== undefined || raw.tail !== undefined) {
    if (raw.prompts !== undefined || raw.prompt_order !== undefined) throw new Error('这份预设把两套编排格式混在一起了，分不清按哪套排。');
    head = list(raw.head === undefined ? [] : raw.head).map((item, index) => parseEntry(item, index, warnings));
    tail = list(raw.tail === undefined ? [] : raw.tail).map((item, index) => parseEntry(item, head.length + index, warnings));
    if (head.some(item => item.section === 'tail') || tail.some(item => item.section === 'head')) {
      throw new Error('条目的区段标记跟它放在 head 还是 tail 拧巴了，没导进来。');
    }
    unique([...head, ...tail]);
  } else {
    const entries = list(raw.prompts).map((item, index) => parseEntry(item, index, warnings));
    unique(entries);
    const ordered = orderEntries(entries, raw.prompt_order, warnings);
    const firstTail = ordered.findIndex(item => item.section === 'tail');
    const boundary = firstTail < 0 ? ordered.length : firstTail;
    if (ordered.slice(boundary).some(item => item.section === 'head')) {
      throw new Error('头部和尾部标记串到一块儿了，理不出原顺序；改顺了再导进来吧。');
    }
    head = ordered.slice(0, boundary);
    tail = ordered.slice(boundary);
    if (!ordered.some(item => item.section)) warnings.push('这份预设没标明头尾位置，按原本顺序留着了；待会儿在左边把功能层和“最新正文”拖到合适位置就行。');
  }
  const entries = [...head, ...tail].map(item => item.entry);
  const panel = extractPresetPanel(raw, entries.map(entry => entry.id));
  if (panel.groups.length || panel.schemes.length) warnings.unshift(`带着作者的 ${panel.groups.length} 个分类、${panel.schemes.length} 套方案，已经一起收下。`);
  return { presetName, head: head.map(item => item.entry), tail: tail.map(item => item.entry), ...panel, warnings };
}
