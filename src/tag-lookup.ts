export type TagCategory = 'character' | 'copyright' | 'general' | 'artist' | 'meta' | 'unknown';

export interface TagSuggestion {
  /** Standard underscore tag, e.g. `priestess_(goblin_slayer!)`. */
  tag: string;
  /** Human-readable space form, e.g. `priestess (goblin slayer!)`. */
  label: string;
  category: TagCategory;
  /** Matched Chinese/Japanese/alias term from Danbooru other_names. */
  matchedAlias?: string;
  /** Danbooru post count when returned by Danbooru. */
  danbooruCount?: number;
  /** NovelAI tag count for the active model when verified by NAI suggest-tags (0 means not indexed). */
  naiCount?: number;
  /** Inferred copyright tag from `name_(copyright)`, e.g. `goblin_slayer!`. */
  copyrightTag?: string;
  sources: Array<'nai' | 'danbooru'>;
}

export interface TagLookupResult {
  items: TagSuggestion[];
  naiModel: string;
  warnings: string[];
}

const NAI_SUGGEST_ENDPOINT = 'https://image.novelai.net/ai/generate-image/suggest-tags';
const DANBOORU_AUTOCOMPLETE_ENDPOINT = 'https://danbooru.donmai.us/autocomplete.json';
const DANBOORU_TAGS_ENDPOINT = 'https://danbooru.donmai.us/tags.json';
const REQUEST_TIMEOUT_MS = 8_000;
const CACHE_LIMIT = 120;

const GENERIC_PAREN_SUFFIXES = new Set([
  'cosplay', 'character', 'series', 'game', 'anime', 'manga', 'novel',
  'style', 'costume', 'outfit', 'ver', 'version', 'default', 'meme',
]);

interface CacheEntry<T> {
  value: T;
  at: number;
}

const searchCache = new Map<string, CacheEntry<TagLookupResult>>();
const copyrightCache = new Map<string, CacheEntry<TagLookupResult>>();
const naiExactCache = new Map<string, CacheEntry<number>>();
const CACHE_TTL_MS = 10 * 60_000;

function readCache<T>(map: Map<string, CacheEntry<T>>, key: string): T | null {
  const hit = map.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) { map.delete(key); return null; }
  return hit.value;
}

function writeCache<T>(map: Map<string, CacheEntry<T>>, key: string, value: T): void {
  if (map.size >= CACHE_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, at: Date.now() });
}

export function clearTagLookupCache(): void {
  searchCache.clear();
  copyrightCache.clear();
  naiExactCache.clear();
}

/** Normalize a tag to standard Danbooru/NAI underscore slug form. */
export function normalizeTagSlug(raw: string): string {
  return raw.trim().replace(/\s+/g, '_');
}

/** Convert an underscore tag to space display form (matching NAI suggest-tags input). */
export function tagToSpaceForm(raw: string): string {
  return raw.trim().replace(/_/g, ' ').replace(/\s+/g, ' ');
}

export function danbooruCategory(code: unknown): TagCategory {
  switch (code) {
    case 0: return 'general';
    case 1: return 'artist';
    case 3: return 'copyright';
    case 4: return 'character';
    case 5: return 'meta';
    default: return 'unknown';
  }
}

export function tagCategoryLabel(category: TagCategory): string {
  switch (category) {
    case 'character': return '角色';
    case 'copyright': return '作品';
    case 'artist': return '画师';
    case 'general': return '特征/服饰';
    case 'meta': return '元标签';
    default: return '标签';
  }
}

/** Extract trailing copyright tag from `name_(copyright)`, skipping generic suffixes like `(cosplay)`. */
export function extractCopyrightFromCharacterTag(tag: string): string | undefined {
  const slug = normalizeTagSlug(tag);
  const match = /_\(([^()]+)\)$/.exec(slug);
  if (!match) return undefined;
  const candidate = match[1].trim();
  if (!candidate || GENERIC_PAREN_SUFFIXES.has(candidate.toLowerCase())) return undefined;
  return candidate;
}

/** Append new tags into an appearance string, skipping case/underscore duplicates without altering existing tags. */
export function mergeAppearanceTags(existing: string, incoming: readonly string[]): { text: string; added: string[] } {
  const canonical = (value: string) => value.trim().toLowerCase().replace(/[\s_]+/g, '_');
  const existingKeys = new Set(
    existing
      .split(/[\n,，]+/)
      .map(canonical)
      .filter(Boolean),
  );
  const added: string[] = [];
  for (const raw of incoming) {
    const clean = raw.trim();
    const key = canonical(clean);
    if (!clean || existingKeys.has(key)) continue;
    existingKeys.add(key);
    added.push(clean);
  }
  if (!added.length) return { text: existing, added: [] };
  const trimmed = existing.trimEnd();
  if (!trimmed) return { text: added.join(', '), added };
  const separator = /[,，]\s*$/.test(trimmed) ? ' ' : ', ';
  return { text: `${trimmed}${separator}${added.join(', ')}`, added };
}

function hasNonAscii(value: string): boolean {
  return /[^\x00-\x7f]/.test(value);
}

async function fetchJsonWithTimeout(url: string, signal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

interface NaiSuggestItem {
  tag: string;
  count: number;
  confidence?: number;
}

async function fetchNaiSuggest(prompt: string, model: string, signal?: AbortSignal): Promise<NaiSuggestItem[]> {
  const query = tagToSpaceForm(prompt);
  if (!query) return [];
  const url = `${NAI_SUGGEST_ENDPOINT}?model=${encodeURIComponent(model)}&prompt=${encodeURIComponent(query)}`;
  const payload = await fetchJsonWithTimeout(url, signal) as { tags?: unknown } | null;
  if (!payload || !Array.isArray(payload.tags)) return [];
  return payload.tags.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const entry = item as { tag?: unknown; count?: unknown; confidence?: unknown };
    if (typeof entry.tag !== 'string' || !entry.tag.trim() || typeof entry.count !== 'number' || !Number.isFinite(entry.count)) return [];
    return [{ tag: entry.tag.trim(), count: entry.count, confidence: typeof entry.confidence === 'number' ? entry.confidence : undefined }];
  });
}

interface DanbooruAutoItem {
  value: string;
  label: string;
  category: TagCategory;
  postCount?: number;
  antecedent?: string;
}

async function fetchDanbooruAutocomplete(query: string, signal?: AbortSignal, limit = 15): Promise<DanbooruAutoItem[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const params = new URLSearchParams({
    'search[query]': trimmed,
    'search[type]': 'tag_query',
    limit: String(limit),
  });
  const payload = await fetchJsonWithTimeout(`${DANBOORU_AUTOCOMPLETE_ENDPOINT}?${params.toString()}`, signal);
  if (!Array.isArray(payload)) return [];
  return payload.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const entry = item as {
      value?: unknown; label?: unknown; category?: unknown; post_count?: unknown; antecedent?: unknown;
      tag?: { name?: unknown; category?: unknown; post_count?: unknown };
    };
    const rawValue = typeof entry.value === 'string' && entry.value.trim()
      ? entry.value.trim()
      : typeof entry.tag?.name === 'string' ? entry.tag.name.trim() : '';
    if (!rawValue) return [];
    const rawCategory = entry.category ?? entry.tag?.category;
    const rawCount = typeof entry.post_count === 'number' ? entry.post_count
      : typeof entry.tag?.post_count === 'number' ? entry.tag.post_count : undefined;
    return [{
      value: normalizeTagSlug(rawValue),
      label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : tagToSpaceForm(rawValue),
      category: danbooruCategory(rawCategory),
      postCount: rawCount,
      antecedent: typeof entry.antecedent === 'string' && entry.antecedent.trim() ? entry.antecedent.trim() : undefined,
    }];
  });
}

async function fetchDanbooruTags(namePattern: string, category: number | null, signal?: AbortSignal, limit = 25): Promise<DanbooruAutoItem[]> {
  const params = new URLSearchParams({
    'search[name_matches]': namePattern,
    'search[order]': 'count',
    limit: String(limit),
  });
  if (category !== null) params.set('search[category]', String(category));
  const payload = await fetchJsonWithTimeout(`${DANBOORU_TAGS_ENDPOINT}?${params.toString()}`, signal);
  if (!Array.isArray(payload)) return [];
  return payload.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const entry = item as { name?: unknown; category?: unknown; post_count?: unknown; is_deprecated?: unknown };
    if (entry.is_deprecated === true || typeof entry.name !== 'string' || !entry.name.trim()) return [];
    const slug = normalizeTagSlug(entry.name);
    return [{
      value: slug,
      label: tagToSpaceForm(slug),
      category: danbooruCategory(entry.category),
      postCount: typeof entry.post_count === 'number' ? entry.post_count : undefined,
    }];
  });
}

/** Verify one exact tag against NAI suggest-tags; returns the model's count (0 if absent) or null on error. */
export async function verifyTagOnNai(tag: string, naiModel: string, signal?: AbortSignal): Promise<number | null> {
  const slug = normalizeTagSlug(tag);
  if (!slug) return null;
  const cacheKey = `${naiModel}::${slug.toLowerCase()}`;
  const cached = readCache(naiExactCache, cacheKey);
  if (cached !== null) return cached;
  try {
    const items = await fetchNaiSuggest(slug, naiModel, signal);
    const exact = items.find(item => normalizeTagSlug(item.tag).toLowerCase() === slug.toLowerCase());
    const count = exact ? exact.count : 0;
    writeCache(naiExactCache, cacheKey, count);
    return count;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

function categoryRank(category: TagCategory): number {
  switch (category) {
    case 'character': return 0;
    case 'copyright': return 1;
    case 'general': return 2;
    case 'artist': return 3;
    case 'meta': return 4;
    default: return 5;
  }
}

function sortSuggestions(items: TagSuggestion[]): TagSuggestion[] {
  return [...items].sort((a, b) => {
    const rankDiff = categoryRank(a.category) - categoryRank(b.category);
    if (rankDiff !== 0) return rankDiff;
    const scoreA = (a.naiCount ?? 0) * 2 + (a.danbooruCount ?? 0);
    const scoreB = (b.naiCount ?? 0) * 2 + (b.danbooruCount ?? 0);
    return scoreB - scoreA || a.tag.localeCompare(b.tag);
  });
}

function mergeDualResults(danbooru: readonly DanbooruAutoItem[], nai: readonly NaiSuggestItem[]): TagSuggestion[] {
  const bySlug = new Map<string, TagSuggestion>();
  for (const item of danbooru) {
    const key = item.value.toLowerCase();
    const copyrightTag = item.category === 'character' ? extractCopyrightFromCharacterTag(item.value) : undefined;
    bySlug.set(key, {
      tag: item.value,
      label: item.label,
      category: item.category,
      ...(item.antecedent ? { matchedAlias: item.antecedent } : {}),
      ...(item.postCount !== undefined ? { danbooruCount: item.postCount } : {}),
      ...(copyrightTag ? { copyrightTag } : {}),
      sources: ['danbooru'],
    });
  }
  for (const item of nai) {
    const slug = normalizeTagSlug(item.tag);
    const key = slug.toLowerCase();
    const existing = bySlug.get(key);
    if (existing) {
      existing.naiCount = item.count;
      if (!existing.sources.includes('nai')) existing.sources.push('nai');
    } else {
      const copyrightTag = extractCopyrightFromCharacterTag(slug);
      bySlug.set(key, {
        tag: slug,
        label: item.tag,
        category: copyrightTag ? 'character' : 'unknown',
        naiCount: item.count,
        ...(copyrightTag ? { copyrightTag } : {}),
        sources: ['nai'],
      });
    }
  }
  return sortSuggestions([...bySlug.values()]);
}

/**
 * Dual-source tag search:
 * - Danbooru autocomplete handles Chinese/Japanese aliases and English prefixes, with accurate categories.
 * - NAI suggest-tags verifies active-model coverage and training counts.
 */
export async function searchTags(query: string, naiModel: string, signal?: AbortSignal): Promise<TagLookupResult> {
  const trimmed = query.trim();
  if (!trimmed) return { items: [], naiModel, warnings: [] };
  const cacheKey = `${naiModel}::${trimmed.toLowerCase()}`;
  const cached = readCache(searchCache, cacheKey);
  if (cached) return cached;

  const warnings: string[] = [];
  const nonAscii = hasNonAscii(trimmed);
  const danbooruPromise = fetchDanbooruAutocomplete(trimmed, signal, 15).catch(error => {
    if (signal?.aborted) throw error;
    warnings.push('Danbooru 暂未连通，仅展示 NAI 词库结果。');
    return [] as DanbooruAutoItem[];
  });
  const naiPromise = nonAscii
    ? Promise.resolve([] as NaiSuggestItem[])
    : fetchNaiSuggest(trimmed, naiModel, signal).catch(error => {
      if (signal?.aborted) throw error;
      warnings.push('NAI 词库暂未连通，仅展示 Danbooru 结果。');
      return [] as NaiSuggestItem[];
    });

  const [danbooruItems, naiItems] = await Promise.all([danbooruPromise, naiPromise]);
  if (signal?.aborted) throw new DOMException('查词已取消。', 'AbortError');

  const merged = mergeDualResults(danbooruItems, naiItems);

  // For Chinese/Japanese queries, auto-verify the top 4 character/copyright hits on NAI so users see NAI counts immediately.
  if (nonAscii && merged.length) {
    const candidates = merged.filter(item => item.naiCount === undefined && (item.category === 'character' || item.category === 'copyright')).slice(0, 4);
    let naiFailed = false;
    await Promise.all(candidates.map(async item => {
      const count = await verifyTagOnNai(item.tag, naiModel, signal);
      if (count === null) naiFailed = true;
      else {
        item.naiCount = count;
        if (count > 0 && !item.sources.includes('nai')) item.sources.push('nai');
      }
    }));
    if (naiFailed && candidates.every(item => item.naiCount === undefined)) {
      warnings.push('NAI 热度验真暂未连通，Danbooru 结果仍可直接使用。');
    }
  }

  const result: TagLookupResult = { items: sortSuggestions(merged), naiModel, warnings };
  if (!warnings.length) writeCache(searchCache, cacheKey, result);
  return result;
}

/** List popular characters belonging to a copyright tag (e.g. `goblin_slayer!`) and verify top hits on NAI. */
export async function listCopyrightCharacters(copyrightTag: string, naiModel: string, signal?: AbortSignal): Promise<TagLookupResult> {
  const slug = normalizeTagSlug(copyrightTag);
  if (!slug) return { items: [], naiModel, warnings: [] };
  const cacheKey = `${naiModel}::${slug.toLowerCase()}`;
  const cached = readCache(copyrightCache, cacheKey);
  if (cached) return cached;

  const warnings: string[] = [];
  const baseName = slug.replace(/[!?.]+$/, '');
  const patterns = [`*_(${slug})`];
  if (baseName && baseName !== slug) patterns.push(`*${baseName}*`);
  else if (slug.length >= 4) patterns.push(`*${slug}*`);

  let danbooruItems: DanbooruAutoItem[] = [];
  try {
    const batches = await Promise.all(patterns.map((pattern, index) => fetchDanbooruTags(pattern, 4, signal, index === 0 ? 25 : 10)));
    const seen = new Set<string>();
    for (const batch of batches) {
      for (const item of batch) {
        const key = item.value.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        danbooruItems.push(item);
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    warnings.push('Danbooru 作品角色列表暂未连通，稍后再试。');
  }

  if (signal?.aborted) throw new DOMException('查词已取消。', 'AbortError');

  const items: TagSuggestion[] = danbooruItems.slice(0, 25).map(item => ({
    tag: item.value,
    label: item.label,
    category: 'character',
    ...(item.postCount !== undefined ? { danbooruCount: item.postCount } : {}),
    copyrightTag: extractCopyrightFromCharacterTag(item.value) ?? slug,
    sources: ['danbooru'],
  }));

  // Auto-verify top 5 characters on NAI without hammering the endpoint.
  let naiFailed = false;
  await Promise.all(items.slice(0, 5).map(async item => {
    const count = await verifyTagOnNai(item.tag, naiModel, signal);
    if (count === null) naiFailed = true;
    else {
      item.naiCount = count;
      if (count > 0 && !item.sources.includes('nai')) item.sources.push('nai');
    }
  }));
  if (naiFailed && items.slice(0, 5).every(item => item.naiCount === undefined)) {
    warnings.push('NAI 热度验真暂未连通，以下展示 Danbooru 角色列表。');
  }

  const result: TagLookupResult = { items: sortSuggestions(items), naiModel, warnings };
  if (!warnings.length) writeCache(copyrightCache, cacheKey, result);
  return result;
}
