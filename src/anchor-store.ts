import { getHostStore, HOST_NAMESPACE, readHostJson, withHostLock, writeHostJson } from './host-storage.js';
import { withFault } from './pet-events.js';

export interface AnchorOutfit {
  id: string;
  name: string;
  tags: string;
  /** Optional reference picture of the character in this outfit (GPT / Gemini / Grok). */
  image: Blob | null;
}

/** 'both' sends the picture plus the text tags; 'image' lets an attached picture replace the covered text. */
export type AnchorReferenceMode = 'both' | 'image';
export const ANCHOR_GLOBAL_SCOPE = 'global';

/** Two characters can see each other's names when either is global or both belong to the same card. */
export function anchorScopesOverlap(left: string, right: string): boolean {
  return left === right || left === ANCHOR_GLOBAL_SCOPE || right === ANCHOR_GLOBAL_SCOPE;
}

/** Characters a chat may use: its own cards' plus the global ones. */
export function anchorsForScope<T extends Pick<CharacterAnchor, 'scope'>>(anchors: readonly T[], scopes: readonly string[] | null): T[] {
  return anchors.filter(anchor => anchor.scope === ANCHOR_GLOBAL_SCOPE || (scopes?.includes(anchor.scope) ?? false));
}

export interface CharacterAnchor {
  id: string;
  name: string;
  aliases: string[];
  appearance: string;
  negative: string;
  outfits: AnchorOutfit[];
  selectedOutfitId: string;
  portrait: Blob | null;
  /** 'global' or the chat scope of the card it belongs to (same key as image history). */
  scope: string;
  scopeName: string;
  referenceMode: AnchorReferenceMode;
  updatedAt: number;
}

export const ANCHOR_NAME_LIMIT = 80;
export const ANCHOR_ALIAS_LIMIT = 20;
export const ANCHOR_TAG_LIMIT = 32_768;
export const ANCHOR_PORTRAIT_LIMIT = 10 * 1024 * 1024;
const databaseName = 'witch-paintbox-anchors';
const storeName = 'characters';
const listeners = new Set<() => void>();
let connection: Promise<IDBDatabase> | null = null;
const hostTable = 'anchors';
const hostLock = 'anchor-library';
type NativeOutfit = Omit<AnchorOutfit, 'image'> & { imageKey: string | null };
type NativeAnchor = Omit<CharacterAnchor, 'portrait' | 'outfits'> & { portraitKey: string | null; outfits: NativeOutfit[] };
const assetKey = /^portrait-[a-f0-9]{64}\.(?:png|jpg|webp)$/;

function database(): Promise<IDBDatabase> {
  if (connection) return connection;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => fail('半天没打开角色库，先关掉其他酒馆页面再试试。'), 15_000);
    function fail(message: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(withFault(new Error(message), 'storage'));
    }
    let request: IDBOpenDBRequest;
    try { request = window.indexedDB.open(databaseName, 2); }
    catch { fail('浏览器打不开角色库，看看是不是站点存储权限被拦住了。'); return; }
    request.onblocked = () => fail('角色库正被别的页面占着，关掉其他酒馆页面再试。');
    request.onerror = () => fail(request.error?.name === 'VersionError'
      ? '角色库的数据版本比当前插件新，把画匣更新到新版再试吧。'
      : '浏览器没打开角色库，查一下存储权限或硬盘还够不够空间。');
    request.onupgradeneeded = () => {
      if (settled) { request.transaction?.abort(); return; }
      try {
        const db = request.result;
        const store = db.objectStoreNames.contains(storeName)
          ? request.transaction!.objectStore(storeName)
          : db.createObjectStore(storeName, { keyPath: 'id' });
        // Names are unique per card scope since v2; the library check enforces that, not the index.
        if (store.indexNames.contains('name')) store.deleteIndex('name');
      } catch {
        request.transaction?.abort();
        fail('角色库初始化没成功，原来的记录没动。');
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (settled) { db.close(); return; }
      settled = true;
      clearTimeout(timer);
      const invalidate = () => { if (connection === pending) connection = null; };
      db.onversionchange = () => { invalidate(); db.close(); };
      db.onclose = invalidate;
      resolve(db);
    };
  });
  connection = pending;
  void pending.catch(() => { if (connection === pending) connection = null; });
  return pending;
}

function operationError(action: string, error?: DOMException | null): Error {
  if (error?.name === 'QuotaExceededError') return withFault(new Error(`角色锚定${action}没存上，浏览器存储空间不够了。`), 'storage');
  if (error?.name === 'ConstraintError') return withFault(new Error('已经有同名角色了，换个名字吧。'), 'storage');
  return withFault(new Error(`角色锚定${action}失败了，检查一下站点存储权限再试。`), 'storage');
}

async function transact<T>(mode: IDBTransactionMode, action: string, makeRequest: (store: IDBObjectStore, fail: (error: Error) => void) => IDBRequest<T>): Promise<T> {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    let transaction: IDBTransaction;
    try { transaction = db.transaction(storeName, mode); }
    catch { connection = null; db.close(); reject(operationError(action)); return; }
    let settled = false;
    const timer = setTimeout(() => {
      try { transaction.abort(); } catch { /* Completion may already be pending. */ }
      fail(withFault(new Error(`角色锚定${action}等太久了，还没确认写成，再试一次。`), 'storage'));
    }, 30_000);
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { transaction.abort(); } catch { /* The transaction may already have completed. */ }
      reject(error);
    };
    let request: IDBRequest<T>;
    transaction.onabort = () => fail(operationError(action, transaction.error));
    transaction.onerror = () => fail(operationError(action, transaction.error));
    transaction.oncomplete = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(request.result);
    };
    try {
      request = makeRequest(transaction.objectStore(storeName), fail);
      request.onerror = () => fail(operationError(action, request.error));
    } catch {
      try { transaction.abort(); } catch { /* Failure is reported below. */ }
      fail(operationError(action));
    }
  });
}

function requiredText(value: unknown, label: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`得填上${label}。`);
  const text = value.trim();
  if (text.length > limit) throw new Error(`${label}太长了，最多 ${limit} 个字。`);
  return text;
}

function anchorName(value: unknown, label: string): string {
  const name = requiredText(value, label, ANCHOR_NAME_LIMIT);
  if (/[,，\r\n/]/.test(name)) throw new Error(`${label}不能包含逗号、换行或斜杠。`);
  if (/[\\()[\]{}<>]/.test(name) || name.includes('::')) throw new Error(`${label}不能包含英文括号、反斜杠或提示词权重符号。`);
  return name;
}

function snapshot(value: unknown): CharacterAnchor {
  const anchor = value as CharacterAnchor | null;
  if (!anchor || !Array.isArray(anchor.outfits) || typeof anchor.selectedOutfitId !== 'string'
    || !Number.isFinite(anchor.updatedAt) || anchor.updatedAt < 0
    || (anchor.portrait !== null && !(anchor.portrait instanceof Blob))) {
    throw new Error('这条角色记录格式对不上，原来的记录没动。');
  }
  const ids = new Set<string>();
  const names = new Set<string>();
  const outfits = anchor.outfits.map(outfit => {
    const id = requiredText(outfit?.id, '服装标识', 128);
    const name = anchorName(outfit?.name, '服装名称');
    if (name === '无服装') throw new Error('“无服装”是系统保留词，给这套衣服换个名字吧。');
    if (ids.has(id)) throw new Error('这套衣服的标识撞了，原来的记录没动。');
    if (names.has(name)) throw new Error('同一个角色里不能有两套一样名字的衣服。');
    ids.add(id);
    names.add(name);
    const image = outfit?.image ?? null;
    if (image !== null && (!(image instanceof Blob) || !image.size || image.size > ANCHOR_PORTRAIT_LIMIT)) {
      throw new Error(`服装“${name}”的参考图不能是空的，也不能超过 10 MB。`);
    }
    return { id, name, tags: requiredText(outfit?.tags, '服装标签', ANCHOR_TAG_LIMIT), image: image?.slice(0, image.size, image.type) ?? null };
  });
  const selectedOutfitId = anchor.selectedOutfitId.trim();
  if (selectedOutfitId && !ids.has(selectedOutfitId)) throw new Error('之前选的那套衣服找不到了，重新挑一套吧。');
  if (anchor.portrait && (!anchor.portrait.size || anchor.portrait.size > ANCHOR_PORTRAIT_LIMIT)) {
    throw new Error('封面图片不能是空的，也不能超过 10 MB。');
  }
  const name = anchorName(anchor.name, '角色名称');
  if (!/\p{Script=Han}/u.test(name)) throw new Error('角色名里得带中文汉字，这样才不会和英文生图 tag 混在一起。');
  // Older records and backups predate aliases; no database upgrade is needed.
  const rawAliases = anchor.aliases === undefined ? [] : anchor.aliases;
  if (!Array.isArray(rawAliases)) throw new Error('角色别名列表格式不对，原来的记录没动。');
  if (rawAliases.length > ANCHOR_ALIAS_LIMIT) throw new Error(`每个角色最多添加 ${ANCHOR_ALIAS_LIMIT} 个别名。`);
  const aliasNames = new Set<string>();
  const aliases = Array.from(rawAliases, value => {
    const alias = anchorName(value, '角色别名');
    if (!/\p{Script=Han}/u.test(alias)) throw new Error(`别名“${alias}”里得带中文汉字，才不会和英文 tag 混在一起。`);
    if (alias === name) throw new Error(`别名“${alias}”跟正式名字重了，不用重复写。`);
    if (aliasNames.has(alias)) throw new Error(`别名“${alias}”写重了，留一个就行。`);
    aliasNames.add(alias);
    return alias;
  });
  // Older local records, native manifests and backups have no character negatives.
  const rawNegative = anchor.negative === undefined ? '' : anchor.negative;
  if (typeof rawNegative !== 'string') throw new Error('角色负面词格式不对，原来的记录没动。');
  const negative = rawNegative.trim();
  if (negative.length > ANCHOR_TAG_LIMIT) throw new Error(`角色负面提示词不能超过 ${ANCHOR_TAG_LIMIT} 个字符。`);
  // Characters saved before per-card scoping stay global so nothing stops working.
  const scope = anchor.scope === undefined ? ANCHOR_GLOBAL_SCOPE : anchor.scope;
  if (typeof scope !== 'string' || !scope.trim() || scope.length > 2048) throw new Error('角色归属的角色卡格式不对，原来的记录没动。');
  const scopeName = anchor.scopeName === undefined ? '' : anchor.scopeName;
  if (typeof scopeName !== 'string' || scopeName.length > 200) throw new Error('角色归属的卡名格式不对，原来的记录没动。');
  const referenceMode = anchor.referenceMode === undefined ? 'both' : anchor.referenceMode;
  if (referenceMode !== 'both' && referenceMode !== 'image') throw new Error('角色参考图的发送方式不对，原来的记录没动。');
  return {
    id: requiredText(anchor.id, '角色标识', 128),
    name, aliases,
    appearance: requiredText(anchor.appearance, '固定外貌标签', ANCHOR_TAG_LIMIT),
    negative,
    outfits, selectedOutfitId,
    // A stored Blob is independent of gallery records and their object URLs.
    portrait: anchor.portrait?.slice(0, anchor.portrait.size, anchor.portrait.type) ?? null,
    scope, scopeName: scope === ANCHOR_GLOBAL_SCOPE ? '' : scopeName, referenceMode,
    updatedAt: anchor.updatedAt,
  };
}

function notify(): void {
  for (const listener of listeners) {
    try { listener(); }
    catch (error) { console.warn('[魔女画匣] 角色锚定更新监听失败。', error); }
  }
}

export function newAnchorId(): string {
  return `${Date.now().toString(36)}-${Array.from(crypto.getRandomValues(new Uint32Array(3)), value => value.toString(36)).join('-')}`;
}

export function onAnchorsChanged(callback: () => void): () => void {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}

export async function loadAnchors(): Promise<CharacterAnchor[]> {
  const anchors = getHostStore() ? await withHostLock(hostLock, async () => {
    const records = await nativeManifest();
    const loaded: CharacterAnchor[] = [];
    for (const item of records) {
      const asset = async (key: string | null, label: string): Promise<Blob | null> => {
        if (!key) return null;
        try {
          const normalized = await nativePortrait(await getHostStore()!.getBlob({ namespace: HOST_NAMESPACE, table: hostTable, key }));
          if (!key.endsWith(`.${normalized.extension}`)) throw new Error('这张图的内容和文件后缀对不上。');
          return normalized.data;
        } catch { throw new Error(`角色“${item.name}”的${label}还没同步完，等会儿再试试。`); }
      };
      const portrait = await asset(item.portraitKey, '封面');
      const outfits: AnchorOutfit[] = [];
      for (const { imageKey, ...outfit } of item.outfits) outfits.push({ ...outfit, image: await asset(imageKey, `“${outfit.name}”参考图`) });
      const { portraitKey: _key, ...fields } = item;
      loaded.push(snapshot({ ...fields, outfits, portrait }));
    }
    return loaded;
  }) : await transact('readonly', '读取', store => store.getAll());
  return validateAnchorLibrary(anchors).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

/** Existing native manifests, including an empty library, always take precedence over IndexedDB. */
async function nativeManifest(): Promise<NativeAnchor[]> {
  const stored = await readHostJson('manifest', hostTable);
  if (!stored.found) {
    const old = validateAnchorLibrary(await transact('readonly', '迁移读取', store => store.getAll()));
    return publishAnchors(old);
  }
  const value = stored.value as { version?: unknown; anchors?: unknown } | null;
  if (!value || value.version !== 1 || !Array.isArray(value.anchors)) {
    throw new Error('同步过来的角色库格式不对，本地记录没动，先看看同步状态吧。');
  }
  const records = value.anchors.map((raw): NativeAnchor => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('同步过来的某条角色记录格式不对。');
    const { portraitKey, ...fields } = raw as NativeAnchor;
    if (portraitKey !== null && (typeof portraitKey !== 'string' || !assetKey.test(portraitKey))) {
      throw new Error('同步过来的角色封面标识不对。');
    }
    const rawOutfits = Array.isArray(fields.outfits) ? fields.outfits : [];
    const imageKeys = rawOutfits.map(outfit => {
      const key = (outfit as Partial<NativeOutfit> | null)?.imageKey ?? null;
      if (key !== null && (typeof key !== 'string' || !assetKey.test(key))) throw new Error('同步过来的服装参考图标识不对。');
      return key;
    });
    const { portrait: _portrait, ...anchor } = snapshot({ ...fields, portrait: null,
      outfits: rawOutfits.map(outfit => ({ ...(outfit as object), image: null })) });
    return { ...anchor, portraitKey, outfits: anchor.outfits.map(({ image: _image, ...outfit }, index) => ({ ...outfit, imageKey: imageKeys[index] })) };
  });
  validateAnchorLibrary(records.map(nativeShape));
  return records;
}

async function nativePortrait(blob: Blob): Promise<{ data: Blob; extension: 'png' | 'jpg' | 'webp' }> {
  if (!(blob instanceof Blob) || !blob.size || blob.size > ANCHOR_PORTRAIT_LIMIT) {
    throw new Error('封面图片不能为空，且不能超过 10 MB。');
  }
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const extension = [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte) ? 'png'
    : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'jpg'
      : [82, 73, 70, 70].every((byte, index) => bytes[index] === byte)
        && [87, 69, 66, 80].every((byte, index) => bytes[index + 8] === byte) ? 'webp' : null;
  if (!extension) throw new Error('角色图得是 PNG、JPEG 或 WebP 格式。');
  const type = extension === 'jpg' ? 'image/jpeg' : `image/${extension}`;
  return { data: blob.slice(0, blob.size, type), extension };
}

/** Metadata-only view for name checks; pictures are irrelevant there. */
function nativeShape(item: NativeAnchor): CharacterAnchor {
  const { portraitKey: _key, ...fields } = item;
  return { ...fields, portrait: null, outfits: item.outfits.map(({ imageKey: _image, ...outfit }) => ({ ...outfit, image: null })) };
}

async function nativeAsset(blob: Blob | null): Promise<string | null> {
  if (!blob) return null;
  const normalized = await nativePortrait(blob);
  // Content addressing avoids duplicating the same picture on every metadata edit.
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await normalized.data.arrayBuffer()));
  const key = `portrait-${Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('')}.${normalized.extension}`;
  await getHostStore()!.setBlob({ namespace: HOST_NAMESPACE, table: hostTable, key, data: normalized.data });
  return key;
}

async function nativeRecord(anchor: CharacterAnchor): Promise<NativeAnchor> {
  const { portrait, outfits, ...fields } = anchor;
  const nativeOutfits: NativeOutfit[] = [];
  for (const { image, ...outfit } of outfits) nativeOutfits.push({ ...outfit, imageKey: await nativeAsset(image) });
  return { ...fields, portraitKey: await nativeAsset(portrait), outfits: nativeOutfits };
}

async function publishAnchors(anchors: CharacterAnchor[]): Promise<NativeAnchor[]> {
  const records: NativeAnchor[] = [];
  for (const anchor of anchors) records.push(await nativeRecord(anchor));
  // Publish references only after all assets are durable. Old assets remain for in-flight sync readers.
  await writeHostJson('manifest', { version: 1, anchors: records }, hostTable);
  return records;
}

export async function initializeAnchorHostStorage(): Promise<void> {
  if (getHostStore()) await withHostLock(hostLock, async () => { await nativeManifest(); });
}

export function validateAnchor(value: unknown): CharacterAnchor {
  return snapshot(value);
}

export function validateAnchorLibrary(value: unknown): CharacterAnchor[] {
  if (!Array.isArray(value)) throw new Error('整个角色库格式不对，原来的记录没动。');
  const saved = Array.from(value, validateAnchor);
  const ids = new Set<string>();
  const names = new Map<string, { role: string; kind: string; scope: string; scopeName: string }[]>();
  for (const anchor of saved) {
    if (ids.has(anchor.id)) throw new Error('角色库里撞了重复标识，原来的记录没动。');
    ids.add(anchor.id);
    for (const [index, name] of [anchor.name, ...anchor.aliases].entries()) {
      const kind = index === 0 ? '正式名' : '别名';
      const owners = names.get(name) ?? [];
      // Different cards may reuse a name; a global character's names are visible everywhere.
      const owner = owners.find(item => anchorScopesOverlap(item.scope, anchor.scope));
      if (owner) {
        const where = owner.scope === ANCHOR_GLOBAL_SCOPE ? '（全局）' : owner.scope === anchor.scope ? '' : `（${owner.scopeName || '另一张角色卡'}）`;
        throw new Error(`“${anchor.name}”的${kind}“${name}”跟“${owner.role}”${where}的${owner.kind}重了，换一个叫法吧。`);
      }
      names.set(name, [...owners, { role: anchor.name, kind, scope: anchor.scope, scopeName: anchor.scopeName }]);
    }
  }
  return saved;
}

export async function replaceAnchors(value: CharacterAnchor[]): Promise<void> {
  const saved = validateAnchorLibrary(value);
  if (getHostStore()) {
    await withHostLock(hostLock, async () => {
      await nativeManifest();
      await publishAnchors(saved);
    });
    notify();
    return;
  }
  await transact('readwrite', '恢复', store => {
    const cleared = store.clear();
    for (const anchor of saved) store.put(anchor);
    // transact resolves only after every request commits, including all puts.
    return cleared;
  });
  notify();
}

export async function saveAnchor(anchor: CharacterAnchor): Promise<void> {
  const saved = snapshot(anchor);
  if (getHostStore()) {
    await withHostLock(hostLock, async () => {
      const records = (await nativeManifest()).filter(item => item.id !== saved.id);
      validateAnchorLibrary([...records.map(nativeShape), saved]);
      const updated = await nativeRecord(saved);
      await writeHostJson('manifest', { version: 1, anchors: [...records, updated] }, hostTable);
    });
    notify();
    return;
  }
  await transact('readwrite', '保存', (store, fail) => {
    const request = store.getAll();
    request.onsuccess = () => {
      try {
        // Read and check every name in this write transaction so concurrent tabs
        // cannot claim the same alias between validation and the final put.
        validateAnchorLibrary([...request.result.filter(item => item?.id !== saved.id), saved]);
        store.put(saved);
      } catch (error) {
        fail(error instanceof Error ? error : operationError('保存'));
      }
    };
    return request;
  });
  notify();
}

export async function deleteAnchor(id: string): Promise<void> {
  const key = requiredText(id, '角色标识', 128);
  if (getHostStore()) {
    await withHostLock(hostLock, async () => {
      const anchors = (await nativeManifest()).filter(anchor => anchor.id !== key);
      await writeHostJson('manifest', { version: 1, anchors }, hostTable);
    });
    notify();
    return;
  }
  await transact('readwrite', '删除', store => store.delete(key));
  notify();
}
