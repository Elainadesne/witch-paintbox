import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSettingsStorage, initializeSettingsStorage } from '../dist/host-settings.js';
import { defaultModelSettings, loadAllModelSettings, saveAllModelSettings, modelPresetSettings, modelSharedSettings } from '../dist/model-settings.js';
import { IMAGE_PROVIDERS } from '../dist/image-settings.js';

function createMemoryStorage(quotaBytes = Infinity) {
  const map = new Map();
  let used = 0;
  const recalc = () => { used = [...map.entries()].reduce((sum, [k, v]) => sum + (k.length + v.length) * 2, 0); };
  return {
    map,
    get length() { return map.size; },
    key(index) { return [...map.keys()][index] ?? null; },
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) {
      const next = String(value);
      const prev = map.get(key);
      const delta = (prev === undefined ? key.length * 2 : 0) + (next.length - (prev?.length ?? 0)) * 2;
      if (used + delta > quotaBytes) {
        const err = new Error('Storage quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(key, next);
      recalc();
    },
    removeItem(key) { map.delete(key); recalc(); },
    clear() { map.clear(); used = 0; },
  };
}

function createFakeIndexedDb({ failPut = false } = {}) {
  const stores = new Map();
  const getStoreMap = name => {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name);
  };
  const db = {
    objectStoreNames: { contains: name => stores.has(name) },
    createObjectStore(name) { getStoreMap(name); return {}; },
    close() {},
    transaction(name) {
      const map = getStoreMap(name);
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      const finish = () => queueMicrotask(() => { if (tx.error) tx.onerror?.(); else tx.oncomplete?.(); });
      return Object.assign(tx, {
        objectStore() {
          return {
            get(key) {
              const req = { result: map.has(key) ? structuredClone(map.get(key)) : undefined, error: null };
              finish();
              return req;
            },
            put(record) {
              if (failPut) {
                const err = new Error('IDB quota exceeded');
                err.name = 'QuotaExceededError';
                tx.error = err;
              } else {
                map.set(record.key, structuredClone(record));
              }
              finish();
              return { error: tx.error };
            },
            delete(key) {
              map.delete(key);
              finish();
              return { error: null };
            },
          };
        },
      });
    },
  };
  return {
    stores,
    factory: {
      open() {
        const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        queueMicrotask(() => {
          req.onupgradeneeded?.();
          req.onsuccess?.();
        });
        return req;
      },
    },
  };
}

test('large (>5 MiB) model settings save into IndexedDB even when localStorage is completely full', async t => {
  // Simulate a 0-byte-remaining localStorage (every setItem throws QuotaExceededError).
  const ls = createMemoryStorage(0);
  const idb = createFakeIndexedDb();
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: ls,
    indexedDB: idb.factory,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  t.after(() => { globalThis.window = prevWindow; });

  await initializeSettingsStorage();

  // Construct an ~6 MiB AllModelSettings payload across all 4 image providers (previously guaranteed to crash localStorage).
  const bigChunk = '汉'.repeat(40_000); // ~120 KB UTF-8 per entry
  const base = defaultModelSettings();
  const entries = Array.from({ length: 14 }, (_, i) => ({
    id: `entry-${i}`, name: `条目 ${i}`, role: 'system', content: bigChunk, enabled: true,
  }));
  const preset = {
    ...modelPresetSettings(base),
    presetName: '超大型预设',
    head: entries,
    promptOrder: [...entries.map(e => `prompt:${e.id}`), 'layer:worldbook', 'layer:anchors', 'input'],
  };
  const all = {
    version: 2,
    api: modelSharedSettings(base),
    presets: Object.fromEntries(IMAGE_PROVIDERS.map(provider => [provider, structuredClone(preset)])),
  };
  const byteSize = new TextEncoder().encode(JSON.stringify(all)).byteLength;
  assert.ok(byteSize > 5 * 1024 * 1024, `expected >5 MiB payload, got ${byteSize}`);

  await saveAllModelSettings(all);
  assert.equal(ls.map.size, 0, 'must not write giant model settings into localStorage');
  const loaded = loadAllModelSettings();
  assert.equal(loaded.presets.novelai.presetName, '超大型预设');
  assert.equal(loaded.presets.grok.head.length, 14);
});

test('startup migrates legacy localStorage record into IndexedDB and frees localStorage space', async t => {
  const ls = createMemoryStorage(1024 * 1024);
  const idb = createFakeIndexedDb();
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: ls,
    indexedDB: idb.factory,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  t.after(() => { globalThis.window = prevWindow; });

  const key = 'witch-paintbox:test-migrate:v1';
  ls.setItem(key, JSON.stringify({ name: '老数据', items: ['a', 'b'] }));
  const store = createSettingsStorage({
    localKey: key, hostKey: 'test-migrate-v1', label: '测试配置', preferIndexedDb: true,
    defaults: () => ({ name: '', items: [] }),
    validate: v => v,
  });

  await initializeSettingsStorage();
  assert.deepEqual(store.load(), { name: '老数据', items: ['a', 'b'] });
  assert.equal(store.hasSaved(), true);
  assert.equal(ls.getItem(key), null, 'legacy localStorage entry should be removed after IDB migration');
  assert.deepEqual(idb.stores.get('records').get(key).value, { name: '老数据', items: ['a', 'b'] });
});

test('non-preferIndexedDb store stays in localStorage when small and overflows cleanly to IndexedDB on quota error', async t => {
  const ls = createMemoryStorage(400);
  const idb = createFakeIndexedDb();
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: ls,
    indexedDB: idb.factory,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  t.after(() => { globalThis.window = prevWindow; });

  const key = 'witch-paintbox:test-overflow:v1';
  const store = createSettingsStorage({
    localKey: key, hostKey: 'test-overflow-v1', label: '测试小库',
    defaults: () => [],
    validate: v => v,
  });
  await initializeSettingsStorage();

  await store.save([{ id: '1', name: '小项' }]);
  assert.ok(ls.getItem(key) !== null, 'small payload stays in localStorage');

  // Exceed localStorage quota -> spills over seamlessly to IndexedDB and clears localStorage
  await store.save([{ id: '1', name: '超长内容'.repeat(200) }]);
  assert.equal(ls.getItem(key), null, 'localStorage slot freed after overflow to IndexedDB');
  assert.equal(store.load()[0].name, '超长内容'.repeat(200));
});

test('real storage quota failure reports clear size-aware message instead of a vague permission error', async t => {
  const ls = createMemoryStorage(0);
  const idb = createFakeIndexedDb({ failPut: true });
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: ls,
    indexedDB: idb.factory,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };
  t.after(() => { globalThis.window = prevWindow; });

  const store = createSettingsStorage({
    localKey: 'witch-paintbox:test-quota-msg:v1', hostKey: 'test-quota-msg', label: '模型配置', preferIndexedDb: true,
    defaults: () => ({ text: '' }),
    validate: v => v,
  });
  await assert.rejects(
    store.save({ text: 'a'.repeat(5000) }),
    error => /模型配置没存上（约 \d+ KiB），浏览器存储空间配额满了/.test(error.message),
  );
});
