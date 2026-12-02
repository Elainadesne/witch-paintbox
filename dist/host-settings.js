import { getHostStore, readHostJson, withHostLock, writeHostJson } from './host-storage.js';
const DB_NAME = 'witch-paintbox-settings';
const STORE_NAME = 'records';
const CHANNEL_NAME = 'witch-paintbox:settings-sync';
const participants = [];
const writeLock = 'settings';
let syncApiKeys = false;
let ready = false;
let dbPromise = null;
let dbFactory;
let channel = null;
function currentIndexedDb() {
    try {
        const root = globalThis;
        return root.window?.indexedDB ?? root.indexedDB ?? null;
    }
    catch {
        return null;
    }
}
function currentLocalStorage() {
    try {
        const root = globalThis;
        return root.window?.localStorage ?? root.localStorage ?? null;
    }
    catch {
        return null;
    }
}
function isQuotaError(error) {
    if (!error || typeof error !== 'object')
        return false;
    const err = error;
    return err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
        || err.code === 22 || err.code === 1014;
}
function formatByteSize(bytes) {
    if (bytes >= 1024 * 1024)
        return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}
function storageFailureMessage(label, error, approxBytes) {
    if (isQuotaError(error)) {
        const size = approxBytes ? `（约 ${formatByteSize(approxBytes)}）` : '';
        return `${label}没存上${size}，浏览器存储空间配额满了；清理一下旧图片或站点缓存后再试。`;
    }
    const name = error && typeof error === 'object' && 'name' in error ? String(error.name ?? '') : '';
    if (name === 'SecurityError')
        return `${label}没存上，浏览器拦住了站点存储权限（例如无痕模式或禁用了本地数据）。`;
    if (error instanceof Error && error.message && /[\u4e00-\u9fff]/.test(error.message))
        return error.message;
    return `${label}没存上，查一下浏览器存储权限或者空间够不够。`;
}
function openSettingsDb() {
    const factory = currentIndexedDb();
    if (!factory)
        return Promise.reject(new Error('当前环境没有 IndexedDB。'));
    if (dbPromise && dbFactory === factory)
        return dbPromise;
    dbFactory = factory;
    const pending = new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            reject(new Error('浏览器半天打不开配置库，关掉多余的酒馆页签再试试。'));
        }, 15_000);
        let request;
        try {
            request = factory.open(DB_NAME, 1);
        }
        catch (error) {
            clearTimeout(timer);
            settled = true;
            reject(error);
            return;
        }
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE_NAME))
                db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        };
        request.onblocked = () => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            reject(new Error('配置库正被另一个酒馆页面占着，先关掉多余页面再试。'));
        };
        request.onerror = () => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            reject(request.error ?? new Error('浏览器打不开配置库。'));
        };
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => { db.close(); if (dbPromise === pending)
                dbPromise = null; };
            if (settled) {
                db.close();
                return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(db);
        };
    });
    dbPromise = pending;
    void pending.catch(() => { if (dbPromise === pending)
        dbPromise = null; });
    return pending;
}
async function idbGet(key) {
    const db = await openSettingsDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(key);
        tx.oncomplete = () => {
            const row = req.result;
            resolve(row && Object.hasOwn(row, 'value') ? { found: true, value: row.value } : { found: false });
        };
        tx.onabort = tx.onerror = () => reject(tx.error ?? req.error ?? new Error('读取本地配置库失败。'));
    });
}
async function idbPut(key, value) {
    const db = await openSettingsDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put({ key, value, updatedAt: Date.now() });
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('写入本地配置库失败。'));
    });
}
async function idbDelete(key) {
    const db = await openSettingsDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(key);
        tx.oncomplete = () => resolve();
        tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('删除本地配置库记录失败。'));
    });
}
function ensureBroadcastChannel() {
    if (channel || typeof BroadcastChannel !== 'function')
        return;
    try {
        channel = new BroadcastChannel(CHANNEL_NAME);
        // In Node.js test environments, keep the background channel from pinning the process open.
        channel.unref?.();
        channel.addEventListener('message', event => {
            const key = event.data?.key;
            if (typeof key !== 'string')
                return;
            const target = participants.find(item => item.localKey === key);
            if (target)
                void target.refreshFromIdb();
        });
    }
    catch {
        channel = null;
    }
}
function notifyOtherTabs(localKey) {
    try {
        channel?.postMessage({ key: localKey });
    }
    catch { /* Ignore closed or unsupported channels. */ }
}
export function getSyncApiKeys() { return !!getHostStore() && syncApiKeys; }
export async function initializeSettingsStorage() {
    // Load every domain before restoring its synchronous read cache.
    await Promise.all([import('./image-settings.js'), import('./model-settings.js'), import('./shared-outfit-store.js')]);
    ensureBroadcastChannel();
    if (getHostStore()) {
        const options = await readHostJson('sync-options-v1');
        if (options.found) {
            const value = options.value;
            if (!value || typeof value !== 'object' || typeof value.includeApiKeys !== 'boolean') {
                throw new Error('TT 同步开关那项的格式不对，原来的记录没动。');
            }
            syncApiKeys = value.includeApiKeys;
        }
    }
    for (const participant of participants)
        await participant.initialize();
    ready = true;
}
export async function setSyncApiKeys(enabled) {
    if (!getHostStore() || !ready)
        throw new Error('酒馆这边的配置同步还没准备好。');
    await withHostLock(writeLock, async () => {
        if (enabled === syncApiKeys)
            return;
        const operations = participants.map(item => item.prepareKeySync(enabled)).filter(item => item !== null);
        const attempted = [];
        try {
            for (const operation of operations) {
                attempted.push(operation);
                await operation.write();
            }
            await writeHostJson('sync-options-v1', { includeApiKeys: enabled });
            syncApiKeys = enabled;
        }
        catch {
            let restored = true;
            try {
                await writeHostJson('sync-options-v1', { includeApiKeys: syncApiKeys });
            }
            catch {
                restored = false;
            }
            for (const operation of attempted.reverse()) {
                try {
                    await operation.rollback();
                }
                catch {
                    restored = false;
                }
            }
            throw new Error(`密钥同步开关没存上。${restored ? '原本的设置好好的没变。' : '有几项原生配置没来得及回滚，等会儿重设一下再同步。'}`);
        }
    });
}
/**
 * Persists settings locally without hitting the 5 MB localStorage wall:
 * - Large domains (`preferIndexedDb: true`: model-settings, image-settings) store locally in IndexedDB
 *   and automatically migrate & clean up legacy localStorage entries on startup.
 * - Small domains stay in localStorage while they fit (preserving StorageEvent / cross-tab compatibility)
 *   and seamlessly overflow into IndexedDB if localStorage hits QuotaExceededError.
 * - In TauriTavern, TT owns the synced snapshot and IndexedDB holds the local copy (preserving local keys).
 */
export function createSettingsStorage(descriptor) {
    let cached;
    let nativeValue;
    let initialized = false;
    let exists = false;
    let usingIdb = false;
    let idbUnavailable = false;
    function readLegacyLocalStorage() {
        const storage = currentLocalStorage();
        if (!storage)
            return { found: false, raw: null, value: descriptor.defaults() };
        let raw;
        try {
            raw = storage.getItem(descriptor.localKey);
        }
        catch {
            throw new Error(`浏览器读不到${descriptor.label}，看看是不是站点存储权限被拦住了。`);
        }
        if (raw === null)
            return { found: false, raw: null, value: descriptor.defaults() };
        try {
            return { found: true, raw, value: descriptor.validate(JSON.parse(raw)) };
        }
        catch {
            throw new Error(`之前存着的${descriptor.label}这会儿读不出来，放心原始记录没被覆盖掉。`);
        }
    }
    function removeLegacyLocalStorage() {
        try {
            currentLocalStorage()?.removeItem(descriptor.localKey);
        }
        catch { /* Best-effort cleanup. */ }
    }
    function saveLocalStorageOnly(validated) {
        const storage = currentLocalStorage();
        if (!storage)
            return async () => { };
        let previous = null;
        try {
            previous = storage.getItem(descriptor.localKey);
        }
        catch {
            previous = null;
        }
        const raw = JSON.stringify(validated);
        const approxBytes = new TextEncoder().encode(raw).byteLength;
        const restore = async () => {
            try {
                if (storage.getItem(descriptor.localKey) !== raw)
                    return;
                if (previous === null)
                    storage.removeItem(descriptor.localKey);
                else
                    storage.setItem(descriptor.localKey, previous);
            }
            catch { /* Preserve original failure. */ }
        };
        try {
            storage.setItem(descriptor.localKey, raw);
            if (storage.getItem(descriptor.localKey) !== raw)
                throw new Error('回读校验不一致');
        }
        catch (error) {
            void restore();
            throw Object.assign(new Error(storageFailureMessage(descriptor.label, error, approxBytes)), { cause: error });
        }
        return restore;
    }
    async function saveIndexedDb(validated) {
        const approxBytes = new TextEncoder().encode(JSON.stringify(validated)).byteLength;
        let previous = { found: false };
        try {
            previous = await idbGet(descriptor.localKey);
        }
        catch {
            previous = { found: false };
        }
        try {
            await idbPut(descriptor.localKey, validated);
        }
        catch (error) {
            throw new Error(storageFailureMessage(descriptor.label, error, approxBytes));
        }
        usingIdb = true;
        // Free the 5 MB localStorage pool once IndexedDB has durably committed the record.
        removeLegacyLocalStorage();
        return async () => {
            try {
                if (previous.found)
                    await idbPut(descriptor.localKey, previous.value);
                else
                    await idbDelete(descriptor.localKey);
            }
            catch { /* Preserve original failure. */ }
        };
    }
    async function saveLocal(value) {
        const validated = descriptor.validate(value);
        const canUseIdb = !idbUnavailable && currentIndexedDb() !== null;
        if (canUseIdb && (descriptor.preferIndexedDb || usingIdb)) {
            return saveIndexedDb(validated);
        }
        try {
            return saveLocalStorageOnly(validated);
        }
        catch (error) {
            // Even a non-preferIndexedDb store overflows cleanly to IndexedDB if localStorage is full.
            const cause = error.cause ?? error;
            if (canUseIdb && isQuotaError(cause)) {
                return saveIndexedDb(validated);
            }
            throw error;
        }
    }
    function forHost(value, includeKeys = syncApiKeys) {
        const snapshot = descriptor.validate(value);
        return descriptor.validate(!includeKeys && descriptor.stripKeys ? descriptor.stripKeys(snapshot) : snapshot);
    }
    function load() {
        if (getHostStore()) {
            if (!initialized || cached === undefined)
                throw new Error(`${descriptor.label}还在初始化 TT 存储，等它跑完。`);
            return descriptor.validate(cached);
        }
        if (usingIdb || (initialized && cached !== undefined && descriptor.preferIndexedDb)) {
            return descriptor.validate(cached ?? descriptor.defaults());
        }
        return readLegacyLocalStorage().value;
    }
    async function commit(value) {
        if (getHostStore() && !initialized)
            throw new Error(`${descriptor.label}还在初始化 TT 存储，等它跑完。`);
        const validated = descriptor.validate(value);
        const prevCached = cached;
        const prevExists = exists;
        const restoreLocal = await saveLocal(validated);
        if (getHostStore()) {
            const saved = forHost(validated);
            try {
                await writeHostJson(descriptor.hostKey, saved);
            }
            catch {
                await restoreLocal();
                cached = prevCached;
                exists = prevExists;
                throw new Error(`${descriptor.label}没写进 TT 存储里，再试一次。`);
            }
            cached = descriptor.validate(validated);
            nativeValue = saved;
            exists = true;
        }
        else {
            cached = descriptor.validate(validated);
            exists = true;
            if (usingIdb)
                notifyOtherTabs(descriptor.localKey);
        }
        try {
            descriptor.changed?.();
        }
        catch {
            console.warn(`[魔女画匣] ${descriptor.label}更新监听失败。`);
        }
    }
    async function loadLocalForInit() {
        let idbRecord = { found: false };
        if (currentIndexedDb()) {
            try {
                idbRecord = await idbGet(descriptor.localKey);
            }
            catch {
                idbUnavailable = true;
            }
        }
        else {
            idbUnavailable = true;
        }
        if (idbRecord.found) {
            let validated;
            try {
                validated = descriptor.validate(idbRecord.value);
            }
            catch {
                throw new Error(`之前存着的${descriptor.label}这会儿读不出来，放心原始记录没被覆盖掉。`);
            }
            usingIdb = true;
            removeLegacyLocalStorage();
            return { found: true, value: validated };
        }
        const legacy = readLegacyLocalStorage();
        if (legacy.found && !idbUnavailable && descriptor.preferIndexedDb) {
            // One-time lossless migration: persist to IndexedDB first, then release the 5 MB localStorage slot.
            try {
                await idbPut(descriptor.localKey, legacy.value);
                usingIdb = true;
                removeLegacyLocalStorage();
            }
            catch {
                // If IndexedDB write fails (e.g. strict private mode), keep using the existing localStorage copy.
                idbUnavailable = true;
            }
            return { found: true, value: legacy.value };
        }
        if (!idbUnavailable && descriptor.preferIndexedDb)
            usingIdb = true;
        return { found: legacy.found, value: legacy.value };
    }
    participants.push({
        localKey: descriptor.localKey,
        async initialize() {
            const local = await loadLocalForInit();
            if (getHostStore()) {
                const saved = await readHostJson(descriptor.hostKey);
                if (saved.found) {
                    nativeValue = descriptor.validate(saved.value);
                    cached = descriptor.validate(!syncApiKeys && descriptor.restoreKeys
                        ? descriptor.restoreKeys(descriptor.validate(nativeValue), local.value) : nativeValue);
                    exists = true;
                }
                else {
                    cached = descriptor.validate(local.value);
                    exists = local.found;
                    if (exists) {
                        nativeValue = forHost(cached);
                        await writeHostJson(descriptor.hostKey, nativeValue);
                    }
                }
            }
            else {
                cached = descriptor.validate(local.value);
                exists = local.found;
            }
            initialized = true;
        },
        async refreshFromIdb() {
            if (getHostStore() || !usingIdb || idbUnavailable)
                return;
            try {
                const row = await idbGet(descriptor.localKey);
                if (!row.found)
                    return;
                cached = descriptor.validate(row.value);
                exists = true;
                descriptor.changed?.();
            }
            catch { /* Ignore background refresh errors. */ }
        },
        prepareKeySync(enabled) {
            if (!descriptor.stripKeys || !exists || cached === undefined || nativeValue === undefined)
                return null;
            const snapshot = descriptor.validate(cached);
            const previous = descriptor.validate(nativeValue);
            const next = forHost(snapshot, enabled);
            return {
                async write() {
                    // Retain keys received from another device in IndexedDB before stripping the native copy.
                    await saveLocal(snapshot);
                    await writeHostJson(descriptor.hostKey, next);
                    nativeValue = next;
                },
                async rollback() { await writeHostJson(descriptor.hostKey, previous); nativeValue = previous; },
            };
        },
    });
    return {
        load,
        hasSaved() {
            if (getHostStore() || usingIdb || (initialized && descriptor.preferIndexedDb))
                return exists;
            return readLegacyLocalStorage().found;
        },
        save(value) {
            const snapshot = descriptor.validate(value);
            return withHostLock(writeLock, () => commit(snapshot));
        },
        update(change) {
            return withHostLock(writeLock, () => commit(descriptor.validate(change(load()))));
        },
    };
}
