import { expectedImageSize, generateConfiguredImage, generateEditedImage, imageSettingsForMarker } from './image-provider.js';
import { loadImageSettings } from './image-settings.js';
import { imageChatContext } from './chat-host.js';
import { createImageGallery } from './image-gallery.js';
import { loadImageHistory, saveImageHistory, deleteImageHistory, historyWasDeleted } from './image-history.js';
import { currentPreferences } from './settings.js';
import { awaitSifangChatRefresh } from './sifang-chat.js';
import { emitPetEvent, petEnd, petFault, petTaskId } from './pet-events.js';
/** The native view is transient. History, gallery and requests keep the plugin's existing storage and queue. */
export function createSifangImageControl(entry, root, hooks) {
    const controller = new AbortController();
    let request = null;
    let phase = 'idle';
    let status = '正在翻出以前画的图…';
    let history = [];
    let selectedId = null;
    let historyAvailable = false;
    let deletedBefore = 0;
    let veils = 0;
    let veiled = false;
    const deletedIds = new Set();
    const saves = new Map();
    const historyKey = entry.historyKey;
    const gallery = createImageGallery(entry.marker.summary, controller.signal, {
        onSelect(id) { selectedId = id; show(); },
        onRegenerate(edit) { return generate(undefined, edit); },
        async onDelete(id) {
            const index = history.findIndex(item => item.entry.id === id);
            if (index < 0)
                return;
            await saves.get(id)?.catch(() => { });
            if (historyKey)
                await deleteImageHistory(id);
            if (controller.signal.aborted)
                return;
            remove({ deletedIds: [id] });
        },
    });
    root.append(gallery.element);
    function show() {
        if (controller.signal.aborted)
            return;
        gallery.setImages(history, selectedId);
        hooks.update({ state: phase, status, blob: history.find(item => item.entry.id === selectedId)?.entry.blob ?? null, veiled });
    }
    function report(text) { status = text; show(); }
    function remove(change) {
        change.deletedIds?.forEach(id => deletedIds.add(id));
        deletedBefore = Math.max(deletedBefore, change.before ?? 0);
        const removed = history.filter(item => historyWasDeleted(item.entry, change));
        history = history.filter(item => !historyWasDeleted(item.entry, change));
        if (!history.some(item => item.entry.id === selectedId))
            selectedId = history.at(-1)?.entry.id ?? null;
        if (removed.length && !request)
            status = history.length ? `还剩 ${history.length} 张图` : '旧图清掉了，想要的话可以重画。';
        show();
        removed.forEach(item => URL.revokeObjectURL(item.url));
    }
    // The desktop pet hides a new picture while it flies in; the frame shows it again after 4 s at the latest.
    function veil(stop) {
        const current = ++veils;
        veiled = true;
        show();
        const release = () => {
            if (veils !== current)
                return;
            stop();
            veiled = false;
            show();
        };
        setTimeout(release, 4000);
        return release;
    }
    const ready = (historyKey ? loadImageHistory(historyKey) : Promise.resolve([])).then(entries => {
        if (controller.signal.aborted)
            return;
        historyAvailable = true;
        history = entries.filter(item => item.createdAt >= deletedBefore && !deletedIds.has(item.id))
            .map(item => ({ entry: item, url: URL.createObjectURL(item.blob) }));
        selectedId = history.at(-1)?.entry.id ?? null;
        report(history.length ? `已恢复 ${history.length} 张图片 · 点击查看历史` : '');
    }).catch(error => report(error instanceof Error ? error.message : '图片历史读取失败。'));
    async function generate(autoSignal, customPrompt) {
        if (controller.signal.aborted || request || autoSignal?.aborted || !hooks.current())
            return;
        const job = new AbortController();
        const cancel = () => job.abort();
        controller.signal.addEventListener('abort', cancel, { once: true });
        autoSignal?.addEventListener('abort', cancel, { once: true });
        request = job;
        phase = 'queued';
        const initialStatus = customPrompt ? '正在按修改后的提示词加入队列…' : '正在加入队列…';
        report(initialStatus);
        gallery.setBusy(true, initialStatus);
        const pet = petTaskId();
        const source = autoSignal ? 'auto' : 'floor';
        const floor = hooks.floor();
        const endPet = petEnd();
        const petImage = { type: 'end', id: pet, task: 'image', source, floor };
        try {
            const settings = imageSettingsForMarker(loadImageSettings(), entry.marker);
            const parameters = expectedImageSize(settings);
            emitPetEvent({ type: 'image', id: pet, source, phase: 'start', provider: settings.provider, floor, turn: true,
                summary: entry.marker.summary, again: history.length > 0, width: parameters.width, height: parameters.height });
            await ready;
            await awaitSifangChatRefresh();
            job.signal.throwIfAborted();
            if (!hooks.current()) {
                job.abort();
                job.signal.throwIfAborted();
            }
            const onProgress = (progress) => {
                if (!hooks.current() || (progress.state === 'generating' && hooks.pending())) {
                    job.abort();
                    return;
                }
                if (autoSignal && progress.state === 'generating' && (!currentPreferences().autoGenerateImages || !hooks.latest())) {
                    job.abort();
                    return;
                }
                phase = progress.state;
                const text = progress.state === 'queued' ? `排队等着画 · 第 ${progress.position} 位` : '正在画着呢…';
                report(text);
                gallery.setBusy(true, text);
                emitPetEvent({ type: 'image', id: pet, source, phase: progress.state, floor,
                    position: progress.state === 'queued' ? progress.position : undefined, columns: progress.columns,
                    width: parameters.width, height: parameters.height });
            };
            const result = customPrompt
                ? await generateEditedImage(settings, customPrompt, job.signal, onProgress, entry.marker.prompt)
                : await generateConfiguredImage(settings, entry.marker.prompt, job.signal, onProgress, settings.positive);
            await awaitSifangChatRefresh();
            if (job.signal.aborted || controller.signal.aborted || !hooks.current()) {
                endPet({ ...petImage, result: 'dropped', paid: true, message: '' });
                return;
            }
            const item = {
                id: `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(2)).join('-')}`,
                ...result, markerKey: historyKey ?? entry.key, createdAt: Date.now(), scenePrompt: entry.marker.prompt,
                title: entry.marker.summary, sourceName: imageChatContext()?.name,
            };
            const save = historyKey ? saveImageHistory(item) : Promise.resolve();
            saves.set(item.id, save);
            history.push({ entry: item, url: URL.createObjectURL(item.blob) });
            selectedId = item.id;
            report('画好啦，正把图存进历史里…');
            gallery.setBusy(true, '画好啦，正把图存进历史里…');
            const place = hooks.watch();
            setTimeout(place.stop, 8000);
            endPet({ ...petImage, result: 'done', message: '', picture: {
                    blob: result.blob, width: result.parameters.width, height: result.parameters.height, target: place.target, veil: () => veil(place.stop),
                } });
            try {
                await save;
                const saved = historyKey ? `存好 ${history.length} 张图 · 点图能翻历史` : '图只临时挂在当前页面上，喜欢记得先下载保存。';
                const finalText = result.referenceNote ? `${saved} · ${result.referenceNote}` : saved;
                report(finalText);
                gallery.setBusy(false, finalText);
                emitPetEvent({ type: 'history', id: pet, saved: true, pageOnly: !historyKey, message: saved });
            }
            catch (error) {
                const failed = `图画好了，不过没存进历史里：${error instanceof Error ? error.message : '浏览器存储写不进去。'}`;
                report(failed);
                gallery.setBusy(false, failed, true);
                emitPetEvent({ type: 'history', id: pet, saved: false, message: failed });
            }
            finally {
                saves.delete(item.id);
            }
        }
        catch (error) {
            if (controller.signal.aborted) {
                endPet({ ...petImage, result: 'dropped', serverMayContinue: phase !== 'queued', message: '' });
                return;
            }
            const cancelled = job.signal.aborted;
            const text = cancelled ? '不再等这张图了，不过对面的生成任务可能还在后台跑。' : error instanceof Error ? error.message : '这张没画出来，等会儿再点一次试试。';
            report(text);
            gallery.setBusy(false, text, !cancelled);
            endPet({ ...petImage, result: cancelled ? 'cancelled' : 'failed', message: status,
                fault: cancelled ? undefined : petFault(error), serverMayContinue: cancelled && phase !== 'queued' });
        }
        finally {
            endPet({ ...petImage, result: 'dropped', message: '' });
            controller.signal.removeEventListener('abort', cancel);
            autoSignal?.removeEventListener('abort', cancel);
            request = null;
            phase = 'idle';
            gallery.setBusy(false);
            show();
        }
    }
    return {
        generate,
        async generateAutomatically(signal) {
            await ready;
            if (signal.aborted || !historyAvailable || history.length || request)
                return;
            await generate(signal);
        },
        cancel() { request?.abort(); },
        open() { if (history.length)
            gallery.open(); },
        removeHistory: remove,
        refresh: show,
        dispose() {
            controller.abort();
            gallery.close();
            gallery.element.remove();
            history.forEach(item => URL.revokeObjectURL(item.url));
            history = [];
        },
    };
}
