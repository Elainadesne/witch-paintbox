import { isSifangEnvironment } from './sifang-host.js';
import type { WorldbookSourceEntry } from './worldbook-source.js';

/** Tavern's own world books are read through its host API, never copied into the plugin library. */
interface TavernContext {
  characters?: Array<{ data?: { extensions?: { world?: unknown } } }>;
  characterId?: string | number;
  chatMetadata?: Record<string, unknown>;
  getRequestHeaders(): HeadersInit;
}

export interface TavernWorldbookInfo {
  name: string;
  /** 'character' for the card's own book, 'chat' for the chat-bound book. */
  bindings: ('character' | 'chat')[];
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

function context(): TavernContext | null {
  if (isSifangEnvironment()) return null;
  const root = globalThis as typeof globalThis & { SillyTavern?: { getContext?: () => unknown } };
  const value = root.SillyTavern?.getContext?.();
  return value && typeof (value as TavernContext).getRequestHeaders === 'function' ? value as TavernContext : null;
}

export function tavernWorldbooksAvailable(): boolean {
  return context() !== null;
}

/** Card-bound and chat-bound book names, shown as badges in the picker. */
function bindings(): Map<string, ('character' | 'chat')[]> {
  const map = new Map<string, ('character' | 'chat')[]>();
  const host = context();
  if (!host) return map;
  const add = (value: unknown, binding: 'character' | 'chat') => {
    if (typeof value !== 'string' || !value.trim()) return;
    const list = map.get(value) ?? [];
    if (!list.includes(binding)) list.push(binding);
    map.set(value, list);
  };
  const character = host.characters?.[Number(host.characterId)];
  add(record(record(character?.data)?.extensions)?.world, 'character');
  add(host.chatMetadata?.world_info, 'chat');
  return map;
}

async function post(path: string, body: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
  const host = context();
  if (!host) throw new Error('没接通酒馆本体，读不了酒馆里的世界书。');
  let response: Response;
  try {
    response = await fetch(path, { method: 'POST', headers: host.getRequestHeaders(), body: JSON.stringify(body), cache: 'no-cache', signal });
  } catch (error) {
    if (signal.aborted) throw new DOMException('读取已取消。', 'AbortError');
    throw new Error('连不上酒馆本体，读不到世界书列表或内容。');
  }
  if (!response.ok) throw new Error(`酒馆没给世界书数据（HTTP ${response.status}），刷新酒馆页面再试试。`);
  const payload = record(await response.json().catch(() => null));
  if (!payload) throw new Error('酒馆回的世界书数据格式不对。');
  return payload;
}

/** Every book stored in this Tavern, with the cards/chat each one is bound to. */
export async function listTavernWorldbooks(signal: AbortSignal): Promise<TavernWorldbookInfo[]> {
  const payload = await post('/api/settings/get', {}, signal);
  const names = Array.isArray(payload.world_names) ? payload.world_names.filter((name): name is string => typeof name === 'string' && Boolean(name.trim())) : [];
  const bound = bindings();
  return [...new Set([...names, ...bound.keys()])]
    .map(name => ({ name, bindings: bound.get(name) ?? [] }))
    .sort((a, b) => b.bindings.length - a.bindings.length || a.name.localeCompare(b.name));
}

function keyList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
  if (typeof value === 'string') return value.split(/[\n,]/).map(item => item.trim()).filter(Boolean);
  return [];
}

/** One stored Tavern book payload, converted to the plugin's entry shape; ids stay the Tavern uids. */
export function tavernWorldbookEntries(raw: unknown): WorldbookSourceEntry[] {
  const entries = record(record(raw)?.entries);
  if (!entries) throw new Error('酒馆这本书里没有条目数据，可能刚建好还是空的。');
  const output: WorldbookSourceEntry[] = [];
  for (const [uid, value] of Object.entries(entries)) {
    const entry = record(value);
    if (!entry || typeof entry.content !== 'string') continue;
    const id = String(entry.uid ?? uid);
    const keys = keyList(entry.key);
    const logic = Number(entry.selectiveLogic);
    output.push({
      id,
      name: typeof entry.comment === 'string' && entry.comment.trim() ? entry.comment : keys[0] ?? `条目 ${id}`,
      content: entry.content,
      enabled: entry.disable !== true,
      activation: {
        constant: entry.constant === true,
        keys,
        secondaryKeys: keyList(entry.keysecondary),
        selective: entry.selective === true,
        selectiveLogic: (logic === 1 || logic === 2 || logic === 3 ? logic : 0) as 0 | 1 | 2 | 3,
        caseSensitive: entry.caseSensitive === true,
        matchWholeWords: entry.matchWholeWords === true,
      },
    });
  }
  return output.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}

export async function readTavernWorldbook(name: string, signal: AbortSignal): Promise<WorldbookSourceEntry[]> {
  const payload = await post('/api/worldinfo/get', { name }, signal);
  return tavernWorldbookEntries(payload);
}
