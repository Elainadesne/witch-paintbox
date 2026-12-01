import assert from 'node:assert/strict';
import { test } from 'node:test';

test('四方读取同一楼层不自触发更新，楼层和存档变更仍通知监听器', async () => {
  let save = { id: 'save-a', name: '测试存档', volume: 'volume-1' };
  let floor = { saveId: save.id, volume: save.volume, floor: 2, node: 'reply-a', role: 'assistant',
    raw: '正文', name: '角色', busy: false, version: 1 };
  const nativeEvents = new Map();
  globalThis.Sifang = {
    apiVersion: 1,
    capabilities: ['native-game', 'native-events', 'native-text-write', 'native-image-markers'],
    game: {
      save: async () => structuredClone(save),
      floor: async () => structuredClone(floor),
      floors: async () => floor ? [{ floor: floor.floor, node: floor.node, role: floor.role }] : [],
      replaceText: async () => structuredClone(floor),
    },
    ui: {
      imageMarkers: async () => {},
      imageMarker: async () => {},
      toast: async () => {},
    },
    on(event, callback) {
      nativeEvents.set(event, callback);
      return () => nativeEvents.delete(event);
    },
  };
  globalThis.SillyTavern = { getContext: () => ({ name2: '测试角色' }) };

  const { initializeSifangChat, captureSifangAssistant, watchSifangChat, awaitSifangChatRefresh } =
    await import('../dist/sifang-chat.js');
  const controller = new AbortController();
  const events = [];
  const stopWatching = watchSifangChat((id, event) => events.push([id, event]));
  try {
    await initializeSifangChat(controller.signal);
    assert.deepEqual(events.splice(0), [[undefined, 'CHAT_CHANGED']]);

    for (let i = 0; i < 2; i++) {
      assert.equal((await captureSifangAssistant()).text, '正文');
    }
    assert.deepEqual(events, []);

    floor = { ...floor, raw: '手动刷新发现的新正文' };
    assert.equal((await captureSifangAssistant()).text, floor.raw);
    assert.deepEqual(events.splice(0), [[undefined, 'MESSAGE_UPDATED']]);
    await captureSifangAssistant();
    assert.deepEqual(events, []);

    nativeEvents.get('edit')({ floor: floor.floor, node: floor.node });
    await awaitSifangChatRefresh();
    assert.deepEqual(events.splice(0), [[2, 'MESSAGE_UPDATED']]);

    floor = { ...floor, raw: '切换后的正文', version: 2 };
    nativeEvents.get('swipe')({ floor: floor.floor, node: floor.node });
    await awaitSifangChatRefresh();
    assert.equal((await captureSifangAssistant()).swipeId, 1);
    assert.deepEqual(events.splice(0), [[2, 'MESSAGE_SWIPED']]);

    save = { ...save, id: 'save-b' };
    floor = { ...floor, saveId: save.id, node: 'reply-b' };
    nativeEvents.get('save')({ saveId: save.id });
    await awaitSifangChatRefresh();
    assert.ok(events.length > 0 && events.every(([, event]) => event === 'CHAT_CHANGED'));
    events.length = 0;
    assert.match((await captureSifangAssistant()).chatId, /save-b/);
    assert.deepEqual(events, []);

    save = null;
    floor = null;
    await assert.rejects(captureSifangAssistant(), /没有可以加配图/);
    assert.deepEqual(events.splice(0), [[undefined, 'CHAT_CHANGED']]);
    await assert.rejects(captureSifangAssistant(), /没有可以加配图/);
    assert.deepEqual(events, []);
  } finally {
    stopWatching();
    controller.abort();
    delete globalThis.Sifang;
    delete globalThis.SillyTavern;
  }
});
