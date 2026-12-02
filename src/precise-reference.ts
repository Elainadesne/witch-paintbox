import { ImageResponseError } from './image-response.js';
import { getHostStore, HOST_NAMESPACE, readHostJson, withHostLock, writeHostJson } from './host-storage.js';
import { blobToBase64 } from './vibe-transfer.js';

/**
 * NovelAI Precise Reference (V5 & V4.5):
 * Official docs: https://docs.novelai.net/en/image/precisereference
 * - V5: Character / Style / Character & Style / Outfit ("costume") + "Prefer same outfit" toggle,
 *   Strength up to 5 (1 at midpoint, negative allowed), no Fidelity slider (secondary = 0),
 *   bucketing to NovelAI's 97-bucket aspect table via center-crop.
 * - V4.5: Character / Style / Character & Style (Outfit skipped), Strength up to 1 (negative allowed),
 *   Fidelity 0–1 (sent as 1 - fidelity in secondary_strength_values), padded to 1024×1536 / 1536×1024 / 1472×1472.
 * - Cost: +5 Anlas per active reference image per generation.
 * - Incompatible with Vibe Transfer (matters on V4.5 where both exist).
 */
export const PRECISE_REF_LIMIT = 12;
export const PRECISE_REF_IMAGE_LIMIT = 10 * 1024 * 1024;
export const PRECISE_REF_ANLAS = 5;

export type PreciseReferenceType = 'character' | 'style' | 'character&style' | 'costume';

export const PRECISE_REF_TYPES: readonly { value: PreciseReferenceType; label: string; v5Only?: boolean }[] = [
  { value: 'character', label: '角色参考 · Character' },
  { value: 'style', label: '画风参考 · Style' },
  { value: 'character&style', label: '角色与画风 · Character & Style' },
  { value: 'costume', label: '服装参考 · Outfit（V5）', v5Only: true },
];

export interface PreciseReferenceSupport {
  supported: boolean;
  mode: 'v5' | 'v4.5' | 'none';
  outfitReferences: boolean;
  fidelity: boolean;
  strengthMax: number;
  preprocess: 'bucket' | 'resize' | 'none';
}

export function preciseReferenceSupport(model: string): PreciseReferenceSupport {
  if (model.startsWith('nai-diffusion-5')) {
    return { supported: true, mode: 'v5', outfitReferences: true, fidelity: false, strengthMax: 5, preprocess: 'bucket' };
  }
  if (model.startsWith('nai-diffusion-4-5')) {
    return { supported: true, mode: 'v4.5', outfitReferences: false, fidelity: true, strengthMax: 1, preprocess: 'resize' };
  }
  return { supported: false, mode: 'none', outfitReferences: false, fidelity: false, strengthMax: 1, preprocess: 'none' };
}

export function defaultPreferSameOutfit(type: PreciseReferenceType): boolean {
  return type === 'character&style';
}

export interface PreciseReferenceItem {
  id: string;
  name: string;
  enabled: boolean;
  type: PreciseReferenceType;
  /** V5 only (Character & Character+Style): starts ON for character&style, OFF for character. */
  preferSameOutfit: boolean;
  /** V5: 0–5 slider (1 at midpoint, negatives allowed); V4.5: 0–1 slider (negatives allowed). */
  strength: number;
  /** V4.5 only: 0–1 (sent as 1 - fidelity). Ignored on V5 (always sent as secondary = 0). */
  fidelity: number;
  image: Blob;
  hash: string;
  createdAt: number;
}

export interface PreciseReferences {
  images: string[];
  descriptions: string[];
  informationExtracted: number[];
  strengths: number[];
  secondaryStrengths: number[];
  count: number;
  skippedOutfits: number;
}

// Exact V5 aspect-ratio bucket table from NovelAI's image client (module 589161).
export const V5_REFERENCE_BUCKETS: readonly (readonly [number, number])[] = [
  [256, 4096], [256, 4032], [256, 3968], [256, 3904], [256, 3840], [256, 3776], [256, 3712],
  [256, 3648], [256, 3584], [256, 3520], [256, 3456], [256, 3392], [256, 3328], [320, 3264],
  [320, 3200], [320, 3136], [320, 3072], [320, 3008], [320, 2944], [320, 2880], [320, 2816],
  [320, 2752], [384, 2688], [384, 2624], [384, 2560], [384, 2496], [384, 2432], [384, 2368],
  [448, 2304], [448, 2240], [448, 2176], [448, 2112], [512, 2048], [512, 1984], [512, 1920],
  [512, 1856], [576, 1792], [576, 1728], [576, 1664], [640, 1600], [640, 1536], [704, 1472],
  [704, 1408], [768, 1344], [768, 1280], [832, 1216], [896, 1152], [960, 1088], [1024, 1024],
  [1088, 960], [1152, 896], [1216, 832], [1280, 768], [1344, 768], [1408, 704], [1472, 704],
  [1536, 640], [1600, 640], [1664, 576], [1728, 576], [1792, 576], [1856, 512], [1920, 512],
  [1984, 512], [2048, 512], [2112, 448], [2176, 448], [2240, 448], [2304, 448], [2368, 384],
  [2432, 384], [2496, 384], [2560, 384], [2624, 384], [2688, 384], [2752, 320], [2816, 320],
  [2880, 320], [2944, 320], [3008, 320], [3072, 320], [3136, 320], [3200, 320], [3264, 320],
  [3328, 256], [3392, 256], [3456, 256], [3520, 256], [3584, 256], [3648, 256], [3712, 256],
  [3776, 256], [3840, 256], [3904, 256], [3968, 256], [4032, 256], [4096, 256],
];

export const V45_REFERENCE_SIZES: readonly (readonly [number, number])[] = [
  [1024, 1536],
  [1536, 1024],
  [1472, 1472],
];

/** Exact wire base_caption used by NovelAI's director_reference_descriptions. Returns null if skipped. */
export function preciseReferenceCaption(
  item: Pick<PreciseReferenceItem, 'type' | 'preferSameOutfit'>,
  support: Pick<PreciseReferenceSupport, 'outfitReferences'>,
): string | null {
  if (item.type === 'style') return 'style';
  if (item.type === 'costume') return support.outfitReferences ? 'costume' : null;
  if (item.type === 'character') {
    return support.outfitReferences && item.preferSameOutfit ? 'character_mainoutfit' : 'character';
  }
  return support.outfitReferences && !item.preferSameOutfit ? 'character&style_anyoutfit' : 'character&style';
}

export function clampStrength(value: number, max = 5): number {
  if (!Number.isFinite(value)) return 1;
  const bound = Math.max(1, max);
  return Math.round(Math.min(bound, Math.max(-bound, value)) * 100) / 100;
}

export function clampFidelity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(1, Math.max(0, value)) * 100) / 100;
}

/** Piecewise slider mapping matching NovelAI V5: 0..50 -> 0..1, 50..100 -> 1..5 (so 1 sits at midpoint). */
export function strengthToTrack(strength: number, max: number): number {
  const clamped = Math.max(0, Math.min(max, Number.isFinite(strength) ? strength : 1));
  if (max <= 1) return Math.round((clamped / Math.max(max, 0.01)) * 100);
  if (clamped <= 1) return Math.round(clamped * 50);
  return Math.round(50 + ((clamped - 1) / (max - 1)) * 50);
}

export function trackToStrength(track: number, max: number): number {
  const pct = Math.max(0, Math.min(100, Number.isFinite(track) ? track : 50));
  const raw = max <= 1
    ? (pct / 100) * max
    : pct <= 50 ? pct / 50 : 1 + ((pct - 50) / 50) * (max - 1);
  return Math.round(raw * 20) / 20;
}

export function computeV5Bucket(width: number, height: number): {
  width: number; height: number; resizeWidth: number; resizeHeight: number; left: number; top: number; unchanged: boolean;
} {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const targetRatio = Math.log(w / h);
  let best = V5_REFERENCE_BUCKETS[0];
  let bestDiff = Math.abs(targetRatio - Math.log(best[0] / best[1]));
  for (const bucket of V5_REFERENCE_BUCKETS) {
    const diff = Math.abs(targetRatio - Math.log(bucket[0] / bucket[1]));
    if (diff < bestDiff) { best = bucket; bestDiff = diff; }
  }
  const [bw, bh] = best;
  const scale = Math.max(bw / w, bh / h);
  const resizeWidth = Math.max(Math.floor(w * scale + 0.5), bw);
  const resizeHeight = Math.max(Math.floor(h * scale + 0.5), bh);
  return {
    width: bw, height: bh, resizeWidth, resizeHeight,
    left: Math.floor((resizeWidth - bw) / 2), top: Math.floor((resizeHeight - bh) / 2),
    unchanged: w === bw && h === bh,
  };
}

export function computeV45Resize(width: number, height: number): {
  width: number; height: number; drawWidth: number; drawHeight: number; offsetX: number; offsetY: number; unchanged: boolean;
} {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const ratio = w / h;
  let best = V45_REFERENCE_SIZES[0];
  let bestDiff = Math.abs(best[0] / best[1] - ratio);
  for (const size of V45_REFERENCE_SIZES) {
    const diff = Math.abs(size[0] / size[1] - ratio);
    if (diff < bestDiff) { best = size; bestDiff = diff; }
  }
  const [tw, th] = best;
  const targetRatio = tw / th;
  const drawWidth = ratio > targetRatio ? tw : Math.round(th * ratio);
  const drawHeight = ratio > targetRatio ? Math.round(tw / ratio) : th;
  return {
    width: tw, height: th, drawWidth, drawHeight,
    offsetX: Math.round((tw - drawWidth) / 2), offsetY: Math.round((th - drawHeight) / 2),
    unchanged: w === tw && h === th && drawWidth === tw && drawHeight === th,
  };
}

function fail(message: string): never {
  throw new ImageResponseError(message, 'setup');
}

async function sha256(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as ArrayBuffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function newId(): string {
  return `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
}

function pictureExtension(bytes: Uint8Array): 'png' | 'jpg' | 'webp' | null {
  if ([137, 80, 78, 71].every((byte, index) => bytes[index] === byte)) return 'png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpg';
  if ([82, 73, 70, 70].every((byte, index) => bytes[index] === byte) && [87, 69, 66, 80].every((byte, index) => bytes[index + 8] === byte)) return 'webp';
  return null;
}

function normalizeType(value: unknown): PreciseReferenceType {
  return value === 'character' || value === 'style' || value === 'character&style' || value === 'costume' ? value : 'character';
}

// ── IndexedDB ──
const databaseName = 'witch-paintbox-precise-refs';
let connection: Promise<IDBDatabase> | null = null;
function database(): Promise<IDBDatabase> {
  if (connection) return connection;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try { request = window.indexedDB.open(databaseName, 1); }
    catch { reject(new Error('浏览器打不开精准参考库，看看是不是站点存储权限被拦住了。')); return; }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'id' });
    };
    request.onblocked = () => reject(new Error('精准参考库正被别的页面占着，关掉多余的酒馆页再试试。'));
    request.onerror = () => reject(new Error('浏览器没打开精准参考库，查一下存储权限或硬盘还够不够地方。'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); if (connection === pending) connection = null; };
      resolve(db);
    };
  });
  connection = pending;
  void pending.catch(() => { if (connection === pending) connection = null; });
  return pending;
}

function done(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(new Error('精准参考没存进去，八成是浏览器存储空间不够了。'));
  });
}

const listeners = new Set<() => void>();
export function onPreciseReferencesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function changed(): void {
  for (const listener of listeners) { try { listener(); } catch { /* View errors stay local. */ } }
}

async function localItems(): Promise<PreciseReferenceItem[]> {
  const db = await database();
  const transaction = db.transaction('items', 'readonly');
  const request = transaction.objectStore('items').getAll();
  await done(transaction);
  return (request.result as PreciseReferenceItem[]).map(sanitizeItem);
}

function sanitizeItem(item: PreciseReferenceItem): PreciseReferenceItem {
  const type = normalizeType(item.type);
  return {
    ...item,
    type,
    preferSameOutfit: typeof item.preferSameOutfit === 'boolean' ? item.preferSameOutfit : defaultPreferSameOutfit(type),
    strength: clampStrength(item.strength, 5),
    fidelity: clampFidelity(item.fidelity),
  };
}

// ── TauriTavern extension data sync (same pattern as vibe-transfer.ts) ──
const hostTable = 'precise-refs';
const hostLock = 'precise-refs';
type NativePreciseRef = Omit<PreciseReferenceItem, 'image'> & { imageKey: string };
interface NativeManifest { version: 1; items: NativePreciseRef[] }

async function putPicture(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const extension = pictureExtension(new Uint8Array(buffer, 0, Math.min(12, buffer.byteLength)));
  if (!extension) fail('精准参考只认 PNG、JPEG 或 WebP 格式的图片。');
  const key = `preciseref-${await sha256(buffer)}.${extension}`;
  await getHostStore()!.setBlob({ namespace: HOST_NAMESPACE, table: hostTable, key, data: blob });
  return key;
}

async function getPicture(key: string, name: string): Promise<Blob> {
  try {
    const blob = await getHostStore()!.getBlob({ namespace: HOST_NAMESPACE, table: hostTable, key });
    const type = key.endsWith('.jpg') ? 'image/jpeg' : key.endsWith('.webp') ? 'image/webp' : 'image/png';
    return blob.slice(0, blob.size, type);
  } catch { throw new Error(`精准参考图“${name}”还在同步中，等同步完了再试。`); }
}

async function toNative(item: PreciseReferenceItem): Promise<NativePreciseRef> {
  const { image, ...fields } = sanitizeItem(item);
  return { ...fields, imageKey: await putPicture(image) };
}

async function nativeManifest(): Promise<NativeManifest> {
  const stored = await readHostJson('manifest', hostTable);
  if (!stored.found) {
    const old = await localItems();
    const manifest: NativeManifest = { version: 1, items: [] };
    for (const item of old) manifest.items.push(await toNative(item));
    await writeHostJson('manifest', manifest, hostTable);
    return manifest;
  }
  const value = stored.value as Partial<NativeManifest> | null;
  if (!value || value.version !== 1 || !Array.isArray(value.items)) fail('同步过来的精准参考格式不对，没盖掉本机记录。');
  const keyPattern = /^preciseref-[a-f0-9]{64}\.(?:png|jpg|webp)$/;
  for (const item of value.items) {
    if (!item || typeof item.id !== 'string' || typeof item.hash !== 'string'
      || typeof item.imageKey !== 'string' || !keyPattern.test(item.imageKey)) {
      fail('同步过来的精准参考有一条格式不对，看看同步状态。');
    }
  }
  return { version: 1, items: value.items };
}

function hostWrite(update: (manifest: NativeManifest) => Promise<void> | void): Promise<void> {
  return withHostLock(hostLock, async () => {
    const manifest = await nativeManifest();
    await update(manifest);
    await writeHostJson('manifest', manifest, hostTable);
  });
}

export async function loadPreciseReferences(): Promise<PreciseReferenceItem[]> {
  let items: PreciseReferenceItem[];
  if (getHostStore()) {
    items = await withHostLock(hostLock, async () => {
      const manifest = await nativeManifest();
      const loaded: PreciseReferenceItem[] = [];
      for (const { imageKey, ...fields } of manifest.items) {
        loaded.push(sanitizeItem({ ...fields, image: await getPicture(imageKey, fields.name) }));
      }
      return loaded;
    });
  } else items = await localItems();
  items.sort((a, b) => a.createdAt - b.createdAt);
  return items;
}

export async function savePreciseReference(item: PreciseReferenceItem): Promise<void> {
  const clean = sanitizeItem(item);
  if (getHostStore()) {
    await hostWrite(async manifest => {
      const native = await toNative(clean);
      const index = manifest.items.findIndex(entry => entry.id === clean.id);
      if (index >= 0) manifest.items[index] = native; else manifest.items.push(native);
    });
  } else {
    const db = await database();
    const transaction = db.transaction('items', 'readwrite');
    transaction.objectStore('items').put(clean);
    await done(transaction);
  }
  changed();
}

export async function deletePreciseReference(id: string): Promise<void> {
  if (getHostStore()) {
    await hostWrite(manifest => { manifest.items = manifest.items.filter(entry => entry.id !== id); });
  } else {
    const db = await database();
    const transaction = db.transaction('items', 'readwrite');
    transaction.objectStore('items').delete(id);
    await done(transaction);
  }
  changed();
}

export async function preciseReferenceFromImage(
  file: Blob,
  name: string,
  type: PreciseReferenceType = 'character',
): Promise<PreciseReferenceItem> {
  if (!file.size || file.size > PRECISE_REF_IMAGE_LIMIT) fail('精准参考图太大了，得在 10 MiB 以内。');
  const buffer = await file.arrayBuffer();
  const ext = pictureExtension(new Uint8Array(buffer, 0, Math.min(12, buffer.byteLength)));
  if (!ext) fail('精准参考只认 PNG、JPEG 或 WebP 格式的图片。');
  const mime = ext === 'jpg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
  const normalized = file.type === mime ? file : new Blob([buffer], { type: mime });
  return {
    id: newId(),
    name: name.replace(/\.[^.]+$/, '').slice(0, 120) || '参考图',
    enabled: true,
    type,
    preferSameOutfit: defaultPreferSameOutfit(type),
    strength: 1,
    fidelity: 1,
    image: normalized,
    hash: await sha256(buffer),
    createdAt: Date.now(),
  };
}

/** Resize/crop a reference image into PNG base64 matching NovelAI's exact V5 bucket or V4.5 pad behavior. */
async function preprocessReferenceImage(blob: Blob, mode: 'bucket' | 'resize'): Promise<string> {
  if (typeof createImageBitmap !== 'function') return blobToBase64(blob);
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob); }
  catch { return fail('有一张精准参考图读不出来，删掉重新传一张吧。'); }
  try {
    if (mode === 'bucket') {
      const plan = computeV5Bucket(bitmap.width, bitmap.height);
      if (plan.unchanged && blob.type === 'image/png') return await blobToBase64(blob);
      const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(plan.width, plan.height)
        : Object.assign(document.createElement('canvas'), { width: plan.width, height: plan.height });
      const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
      if (!ctx) return await blobToBase64(blob);
      ctx.clearRect(0, 0, plan.width, plan.height);
      ctx.drawImage(bitmap, -plan.left, -plan.top, plan.resizeWidth, plan.resizeHeight);
      const out = canvas instanceof HTMLCanvasElement
        ? await new Promise<Blob>(resolve => canvas.toBlob(result => resolve(result ?? blob), 'image/png'))
        : await canvas.convertToBlob({ type: 'image/png' });
      return await blobToBase64(out);
    }
    const plan = computeV45Resize(bitmap.width, bitmap.height);
    if (plan.unchanged && blob.type === 'image/png') return await blobToBase64(blob);
    const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(plan.width, plan.height)
      : Object.assign(document.createElement('canvas'), { width: plan.width, height: plan.height });
    const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!ctx) return await blobToBase64(blob);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, plan.width, plan.height);
    ctx.drawImage(bitmap, plan.offsetX, plan.offsetY, plan.drawWidth, plan.drawHeight);
    const out = canvas instanceof HTMLCanvasElement
      ? await new Promise<Blob>(resolve => canvas.toBlob(result => resolve(result ?? blob), 'image/png'))
      : await canvas.convertToBlob({ type: 'image/png' });
    return await blobToBase64(out);
  } finally { bitmap.close(); }
}

/** Build director_reference_* payload arrays for the enabled Precise References on V5 / V4.5. */
export async function preparePreciseReferences(model: string, signal: AbortSignal): Promise<PreciseReferences | null> {
  const support = preciseReferenceSupport(model);
  if (!support.supported || support.preprocess === 'none') return null;
  let items: PreciseReferenceItem[];
  try { items = await loadPreciseReferences(); } catch { return null; }
  const enabled = items.filter(item => item.enabled);
  if (!enabled.length) return null;
  if (enabled.length > PRECISE_REF_LIMIT) fail(`一次最多只能启用 ${PRECISE_REF_LIMIT} 张精准参考图。`);
  const result: PreciseReferences = {
    images: [], descriptions: [], informationExtracted: [], strengths: [], secondaryStrengths: [],
    count: 0, skippedOutfits: 0,
  };
  for (const item of enabled) {
    signal.throwIfAborted();
    const caption = preciseReferenceCaption(item, support);
    if (!caption) { result.skippedOutfits++; continue; }
    result.images.push(await preprocessReferenceImage(item.image, support.preprocess));
    result.descriptions.push(caption);
    result.informationExtracted.push(1);
    result.strengths.push(clampStrength(item.strength, support.strengthMax));
    const fidelity = support.fidelity ? clampFidelity(item.fidelity) : 1;
    result.secondaryStrengths.push(Number((1 - fidelity).toFixed(4)));
    result.count++;
  }
  return result.count ? result : null;
}

/** Count how many enabled references apply to the current model (for badges and V4.5 conflict warnings). */
export async function countActivePreciseReferences(model: string): Promise<number> {
  const support = preciseReferenceSupport(model);
  if (!support.supported) return 0;
  try {
    const items = await loadPreciseReferences();
    return items.filter(item => item.enabled && preciseReferenceCaption(item, support) !== null).length;
  } catch { return 0; }
}
