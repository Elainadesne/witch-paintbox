import { fetchModelList } from './model-api.js';
import { isModelApiFormat, modelApiFormatInfo } from './model-types.js';
import { featureLayerMessages, listFeatureLayers, onFeatureLayersChanged } from './feature-layers.js';
import { createPromptOrder, detachStoredWorldbook, hasSavedModelSettings, isImageSizeModeSaving, loadModelSettings, saveImageSizeMode, saveModelSettings, modelPresetSettings, modelSharedSettings } from './model-settings.js';
import { modelChoicesView, modelPickerView, modelSettingsView, presetGroupsView, presetIndexView, presetWorkspaceView, worldbookSettingsView, PRESET_PAGE_SIZE, WORLDBOOK_TAB } from './model-view.js';
import { applyScheme, captureScheme, deriveGroups, effectiveGroups, exclusiveOff, newGroupId, UNGROUPED_ID } from './preset-groups.js';
import { currentPreferences, savePresetLayout } from './settings.js';
import { importModelPreset, MAX_PRESET_BYTES, MAX_PRESET_ENTRIES } from './preset-import.js';
import { deleteWorldbook, importWorldbook, listWorldbooks, onWorldbooksChanged, readWorldbook, updateWorldbookEntryContent } from './worldbook-source.js';
import { listTavernWorldbooks, tavernWorldbooksAvailable } from './tavern-worldbook.js';
import { onAnchorsChanged } from './anchor-store.js';
import { onSharedOutfitsChanged } from './shared-outfit-store.js';
import { getContextFilterStatus, onContextFilterStatusChanged } from './context-filter.js';
import { assertChatSnapshot, captureLatestAssistant } from './chat-host.js';
import { getHostStore } from './host-storage.js';
import { IMAGE_PROVIDERS, loadImageSettings } from './image-settings.js';
import { applyImageSizeMode, imageSizeEntryMode, imageSizeSelection, normalizeSizeProtocolEntries } from './image-size-mode.js';
function escape(value) {
    return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
export class ModelConfig {
    settings = null;
    loadError = '';
    saved = '';
    saving = false;
    sizeModeErrors = new Map();
    presetDrafts = new Map();
    container = null;
    page = 'model';
    listeners = null;
    refresh = null;
    bookRequest = null;
    previewRequest = null;
    unsubscribe;
    importRequest = 0;
    draftRevision = 0;
    importNotice = '';
    importError = false;
    selectedKey = '';
    presetPage = 0;
    preview;
    layout = currentPreferences().presetLayout;
    groupTab = '';
    openEntry = '';
    schemeId = '';
    schemeName = '';
    get consoleWorldbook() { return this.page === 'model' && this.layout === 'groups' && this.groupTab === WORLDBOOK_TAB; }
    worldbook = { names: [], tavern: [], tavernAvailable: false,
        book: '', bookSource: 'uploads', entries: [], loading: false, error: '' };
    booksLoaded = false;
    worldbookNotice = '';
    worldbookError = false;
    worldbookDrafts = new Map();
    restoringWorldbookFocus = false;
    worldbookFilter = '';
    worldbookFilterConstant = false;
    /** Every edit saves itself shortly after the player stops; there is no separate save button. */
    saveTimer = 0;
    autoError = '';
    get savingSettings() { return this.saving || isImageSizeModeSaving(); }
    get savingWorldbookContent() { return [...this.worldbookDrafts.values()].some(draft => draft.saving); }
    get hasPendingWrites() { return this.savingSettings || this.saveTimer !== 0 || Boolean(this.worldbook.busy) || this.savingWorldbookContent; }
    constructor() {
        this.reloadSaved();
        const providerChanged = () => this.switchPresetProvider();
        const sizeModeSaving = () => this.syncSave();
        const sizeModeChanged = (event) => {
            const detail = event.detail;
            if (!detail || !IMAGE_PROVIDERS.includes(detail.provider) || (detail.mode !== null && !['fixed', 'ai'].includes(detail.mode)))
                return;
            this.applySavedSizeMode(detail.provider, detail.mode);
        };
        window.addEventListener('witch-paintbox:image-provider-changed', providerChanged);
        window.addEventListener('witch-paintbox:image-size-mode-changed', sizeModeChanged);
        window.addEventListener('witch-paintbox:image-size-mode-saving', sizeModeSaving);
        this.unsubscribe = [
            () => window.removeEventListener('witch-paintbox:image-provider-changed', providerChanged),
            () => window.removeEventListener('witch-paintbox:image-size-mode-changed', sizeModeChanged),
            () => window.removeEventListener('witch-paintbox:image-size-mode-saving', sizeModeSaving),
            onFeatureLayersChanged(() => { this.ensureLayerSlots(); this.render(); }),
            onAnchorsChanged(() => { if (this.selectedKey === 'layer:anchors')
                void this.refreshPreview(); }),
            onSharedOutfitsChanged(() => { if (this.selectedKey === 'layer:anchors')
                void this.refreshPreview(); }),
            onWorldbooksChanged(() => {
                this.booksLoaded = false;
                if (this.worldbook.busy || this.savingWorldbookContent)
                    return;
                if (this.page === 'worldbook' || this.selectedKey === 'layer:worldbook' || this.consoleWorldbook)
                    this.loadSelectedSource();
            }),
            onContextFilterStatusChanged(() => this.syncFilterStatus()),
        ];
    }
    reloadSaved(scope = 'all', provider = loadImageSettings().provider) {
        if (scope === 'all') {
            this.clearSaveTimer();
            this.autoError = '';
        }
        if (scope === 'all')
            this.sizeModeErrors.clear();
        else if (scope === 'presets')
            this.sizeModeErrors.delete(provider);
        if (scope === 'all')
            this.presetDrafts.clear();
        else {
            const draft = this.presetDrafts.get(provider);
            if (draft) {
                const stored = modelPresetSettings(loadModelSettings(provider));
                draft.preset = scope === 'worldbooks' ? { ...draft.preset, worldbooks: stored.worldbooks }
                    : { ...stored, worldbookSource: draft.preset.worldbookSource, worldbooks: draft.preset.worldbooks };
            }
            if (this.settings && this.settings.presetProvider !== provider) {
                if (scope === 'presets') {
                    const stored = loadModelSettings(provider);
                    const flags = { parseImageMarkers: stored.parseImageMarkers, hideImageContext: stored.hideImageContext };
                    Object.assign(this.settings, flags);
                    if (this.saved)
                        this.saved = JSON.stringify({ ...JSON.parse(this.saved), ...flags });
                    this.render();
                    this.syncSave();
                }
                return;
            }
        }
        this.refresh?.abort();
        this.bookRequest?.abort();
        this.previewRequest?.abort();
        this.refresh = this.bookRequest = this.previewRequest = null;
        this.importRequest++;
        this.draftRevision++;
        this.loadError = '';
        if (scope === 'all') {
            this.settings = null;
            this.saved = '';
        }
        this.importNotice = '';
        this.importError = false;
        this.selectedKey = '';
        this.presetPage = 0;
        this.preview = undefined;
        if (scope !== 'presets') {
            this.worldbook = { names: [], tavern: [], tavernAvailable: tavernWorldbooksAvailable(), book: '', bookSource: 'uploads', entries: [], loading: false, error: '', busy: this.worldbook.busy };
            this.booksLoaded = false;
            this.worldbookNotice = '';
            this.worldbookError = false;
        }
        try {
            const stored = loadModelSettings(provider);
            if (scope !== 'all' && this.settings) {
                const fields = scope === 'worldbooks' ? ['worldbooks']
                    : ['presetName', 'head', 'tail', 'promptOrder', 'enabledLayers', 'parseImageMarkers', 'hideImageContext', 'groups', 'schemes'];
                const imported = Object.fromEntries(fields.map(key => [key, structuredClone(stored[key])]));
                this.settings = { ...this.settings, ...imported };
                this.saved = JSON.stringify({ ...(this.saved ? JSON.parse(this.saved) : stored), ...imported });
            }
            else {
                this.settings = stored;
                this.saved = hasSavedModelSettings() ? JSON.stringify(stored) : '';
            }
            this.ensureLayerSlots();
        }
        catch (error) {
            this.loadError = error.message;
        }
        this.render();
        this.loadSelectedSource();
    }
    switchPresetProvider() {
        const provider = loadImageSettings().provider;
        if (this.settings?.presetProvider === provider)
            return;
        const previous = this.settings;
        this.flushSettings();
        this.autoError = '';
        if (previous)
            this.presetDrafts.set(previous.presetProvider, {
                preset: modelPresetSettings(previous), selectedKey: this.selectedKey, page: this.presetPage, notice: this.importNotice, error: this.importError,
            });
        this.refresh?.abort();
        this.bookRequest?.abort();
        this.previewRequest?.abort();
        this.refresh = this.bookRequest = this.previewRequest = null;
        this.importRequest++;
        this.draftRevision++;
        this.loadError = '';
        this.preview = undefined;
        this.booksLoaded = false;
        this.worldbook = { names: [], book: '', entries: [], loading: false, error: '', busy: this.worldbook.busy };
        this.worldbookNotice = '';
        this.worldbookError = false;
        try {
            const stored = loadModelSettings(provider), draft = this.presetDrafts.get(provider);
            this.settings = { ...stored, ...(draft?.preset ?? {}), ...(previous ? modelSharedSettings(previous) : {}) };
            this.saved = hasSavedModelSettings() ? JSON.stringify(stored) : '';
            this.selectedKey = draft?.selectedKey ?? '';
            this.presetPage = draft?.page ?? 0;
            this.importNotice = draft?.notice ?? '';
            this.importError = draft?.error ?? false;
            this.ensureLayerSlots();
        }
        catch (error) {
            this.settings = null;
            this.loadError = error.message;
        }
        this.render();
        this.loadSelectedSource();
    }
    mount(container, page = 'model') {
        this.unmount();
        this.switchPresetProvider();
        this.container = container;
        this.page = page;
        this.listeners = new AbortController();
        const { signal } = this.listeners;
        container.addEventListener('input', event => this.edit(event), { signal });
        container.addEventListener('toggle', event => {
            const picker = event.target;
            if (!(picker instanceof HTMLDetailsElement) || !picker.hasAttribute('data-model-picker') || !picker.open)
                return;
            const search = picker.querySelector('[data-model-search]');
            if (search)
                search.value = '';
            this.renderModelChoices();
        }, { signal, capture: true });
        container.addEventListener('keydown', event => {
            if (event.key !== 'Escape' || !(event.target instanceof Element))
                return;
            const picker = event.target.closest('[data-model-picker]');
            if (!picker?.open)
                return;
            event.preventDefault();
            picker.open = false;
            picker.querySelector('summary')?.focus();
        }, { signal });
        container.addEventListener('focusout', event => {
            if (this.restoringWorldbookFocus || !(event.target instanceof HTMLTextAreaElement))
                return;
            const draft = this.worldbookDrafts.get(JSON.stringify([event.target.dataset.worldbookName, event.target.dataset.worldbookContent]));
            if (draft)
                void this.saveWorldbookContent(draft);
        }, { signal });
        container.addEventListener('change', event => {
            if (event.target instanceof HTMLInputElement && event.target.hasAttribute('data-preset-file'))
                void this.importPresetFile(event.target);
            if (event.target instanceof HTMLInputElement && event.target.hasAttribute('data-worldbook-file'))
                void this.importWorldbookFiles(event.target);
        }, { signal });
        container.addEventListener('click', event => { void this.click(event); }, { signal });
        this.render();
        this.loadSelectedSource();
    }
    maskKey() {
        const key = this.container?.querySelector('[data-model-field="key"]');
        if (key)
            key.type = 'password';
        const toggle = this.container?.querySelector('[data-model-action="toggle-key"]');
        if (toggle) {
            toggle.textContent = '显示';
            toggle.setAttribute('aria-pressed', 'false');
        }
    }
    unmount() {
        this.flushWorldbookEdits();
        this.flushSettings();
        this.importRequest++;
        this.maskKey();
        this.refresh?.abort();
        this.bookRequest?.abort();
        this.previewRequest?.abort();
        this.refresh = this.bookRequest = this.previewRequest = null;
        this.listeners?.abort();
        this.container = null;
    }
    destroy() { this.unmount(); this.unsubscribe.forEach(stop => stop()); }
    isSaved() { return this.saved === JSON.stringify(this.settings); }
    /** Record a player's edit and save it after a short pause. */
    changed(delay = 700) {
        this.draftRevision++;
        this.autoError = '';
        this.queueSave(delay);
    }
    queueSave(delay) {
        this.clearSaveTimer();
        this.saveTimer = window.setTimeout(() => { this.saveTimer = 0; void this.saveSettings(); }, delay);
        this.syncSave();
    }
    clearSaveTimer() {
        if (this.saveTimer)
            clearTimeout(this.saveTimer);
        this.saveTimer = 0;
    }
    /** Closing the panel or leaving the page saves at once instead of waiting for the pause. */
    flushSettings() {
        if (!this.saveTimer)
            return;
        this.clearSaveTimer();
        void this.saveSettings();
    }
    async saveSettings() {
        if (!this.settings || this.isSaved()) {
            this.syncSave();
            return;
        }
        // Another write (or a world book import) is still running: try again right after it.
        if (this.savingSettings || this.worldbook.busy) {
            this.queueSave(400);
            return;
        }
        const invalid = Array.from(this.container?.querySelectorAll('input[type="number"]') ?? []).find(field => !field.checkValidity());
        if (invalid) {
            this.autoError = `“${invalid.closest('label')?.querySelector('span')?.textContent ?? '数值'}”填超范围了，改回来就会自动保存。`;
            this.syncSave();
            return;
        }
        const snapshot = normalizeSizeProtocolEntries(structuredClone(this.settings));
        this.saving = true;
        this.syncSave();
        try {
            await saveModelSettings(snapshot);
            this.sizeModeErrors.delete(snapshot.presetProvider);
            if (this.settings?.presetProvider === snapshot.presetProvider)
                this.saved = JSON.stringify(snapshot);
            else if (this.saved)
                this.saved = JSON.stringify({ ...JSON.parse(this.saved), ...modelSharedSettings(snapshot) });
        }
        catch (error) {
            this.autoError = `刚才没自动存上，好在页面上改的都还在：${error instanceof Error ? error.message : '存储这会儿写不进去。'}`;
        }
        finally {
            this.saving = false;
            this.syncSave();
        }
    }
    applySavedSizeMode(provider, mode) {
        this.sizeModeErrors.delete(provider);
        const draft = this.presetDrafts.get(provider);
        if (draft)
            draft.preset = applyImageSizeMode(draft.preset, mode);
        if (this.settings?.presetProvider !== provider)
            return;
        this.settings = applyImageSizeMode(this.settings, mode);
        if (this.saved)
            this.saved = JSON.stringify(applyImageSizeMode(JSON.parse(this.saved), mode));
        this.draftRevision++;
        this.syncProtocolCheckboxes();
        this.syncSave();
    }
    syncProtocolCheckboxes() {
        if (!this.settings)
            return;
        const entries = new Map([...this.settings.head, ...this.settings.tail].map(entry => [`prompt:${entry.id}`, entry]));
        for (const checkbox of Array.from(this.container?.querySelectorAll('[data-preset-enabled]') ?? [])) {
            const entry = entries.get(checkbox.dataset.presetEnabled);
            if (!entry)
                continue;
            const protocol = imageSizeEntryMode(entry);
            checkbox.checked = entry.enabled;
            checkbox.disabled = !!entry.marker || (!!protocol && this.savingSettings);
            const label = checkbox.closest('label');
            if (label)
                label.title = `${entry.enabled ? '关掉' : '打开'}${entry.name}${protocol ? '（切了会立刻同步画幅模式并保存）' : ''}`;
        }
    }
    async changeSizeProtocol(mode, enabled) {
        if (!this.settings || this.savingSettings) {
            this.syncProtocolCheckboxes();
            return;
        }
        const previous = this.settings;
        const provider = previous.presetProvider;
        const flags = new Map([...previous.head, ...previous.tail]
            .filter(entry => imageSizeEntryMode(entry)).map(entry => [entry.id, entry.enabled]));
        const disable = (entries) => entries.map(entry => imageSizeEntryMode(entry) === mode ? { ...entry, enabled: false } : entry);
        const selection = enabled ? mode : imageSizeSelection({ head: disable(previous.head), tail: disable(previous.tail) });
        this.settings = applyImageSizeMode(previous, selection);
        this.sizeModeErrors.delete(provider);
        this.draftRevision++;
        this.syncSave();
        try {
            // Only protocol flags are committed. New/edited protocol text still needs an explicit save.
            await saveImageSizeMode(provider, selection, { head: previous.head, tail: previous.tail });
        }
        catch (error) {
            const restore = (draft) => {
                const update = (entries) => entries.map(entry => flags.has(entry.id) ? { ...entry, enabled: flags.get(entry.id) } : entry);
                return { ...draft, head: update(draft.head), tail: update(draft.tail) };
            };
            const draft = this.presetDrafts.get(provider);
            if (draft)
                draft.preset = restore(draft.preset);
            if (this.settings?.presetProvider === provider) {
                this.settings = restore(this.settings);
                this.draftRevision++;
            }
            this.sizeModeErrors.set(provider, error instanceof Error ? error.message : '画幅模式没存进去，先给你退回原来的选项了。');
            this.syncSave();
        }
    }
    ensureLayerSlots() {
        if (!this.settings)
            return;
        for (const layer of listFeatureLayers()) {
            if (!this.settings.promptOrder.includes(`layer:${layer.id}`)) {
                this.settings.promptOrder.splice(this.settings.promptOrder.indexOf('input'), 0, `layer:${layer.id}`);
            }
        }
    }
    worldbookState() {
        const draft = this.worldbookDrafts.get(JSON.stringify([this.worldbook.book, this.worldbook.previewId]));
        return { ...this.worldbook, editor: draft, filter: this.worldbookFilter, filterConstant: this.worldbookFilterConstant };
    }
    editWorldbookContent(input) {
        const book = input.dataset.worldbookName, id = input.dataset.worldbookContent;
        if (this.worldbook.busy || book !== this.worldbook.book)
            return;
        const entry = this.worldbook.entries.find(entry => entry.id === id);
        if (!entry)
            return;
        const key = JSON.stringify([book, id]);
        const draft = this.worldbookDrafts.get(key) ?? { book, id, content: entry.content, savedContent: entry.content,
            status: '', error: false, saving: false, queued: false };
        draft.content = input.value;
        draft.error = false;
        draft.status = draft.saving ? '正存着呢，刚新改的等鼠标点到框外就会存上。'
            : draft.content === draft.savedContent ? '内容没改动。' : '还没保存，鼠标点到框外就自动存上。';
        this.worldbookDrafts.set(key, draft);
        this.syncWorldbookContentStatus(draft);
    }
    syncWorldbookContentStatus(draft) {
        const editor = this.container?.querySelector('[data-worldbook-content]');
        if (editor?.dataset.worldbookName !== draft.book || editor.dataset.worldbookContent !== draft.id)
            return;
        const status = this.container?.querySelector('[data-worldbook-content-status]');
        if (status) {
            status.textContent = draft.status;
            status.classList.toggle('is-error', draft.error);
        }
    }
    /** Navigation and closing a dialog may remove focus without dispatching focusout. */
    flushWorldbookEdits() {
        for (const draft of this.worldbookDrafts.values())
            void this.saveWorldbookContent(draft);
    }
    async saveWorldbookContent(draft) {
        if (draft.saving) {
            draft.queued = true;
            return;
        }
        if (draft.content === draft.savedContent)
            return;
        const content = draft.content;
        draft.saving = true;
        draft.queued = false;
        draft.error = false;
        draft.status = '正在自动存进去…';
        // Do not redraw here: focusout precedes the click that may be switching to another entry.
        this.syncWorldbookContentStatus(draft);
        try {
            const saved = await updateWorldbookEntryContent(draft.book, draft.id, content, draft.savedContent);
            draft.savedContent = content;
            draft.status = draft.content === content ? '已经自动存好了。' : '刚又改了几笔，点到框外会自动接着存。';
            if (this.worldbook.book === draft.book) {
                const entry = this.worldbook.entries.find(entry => entry.id === draft.id);
                if (entry)
                    entry.content = saved.content;
                this.syncWorldbookEntryAvailability();
            }
            if (this.page === 'model' && this.selectedKey === 'layer:worldbook')
                void this.refreshPreview();
        }
        catch (error) {
            draft.error = true;
            draft.status = `没存进去，放心你写的内容还留着：${error instanceof Error ? error.message : '查一下存储空间后点到框外再试。'}`;
        }
        finally {
            draft.saving = false;
            this.syncWorldbookContentStatus(draft);
            if (draft.queued && !draft.error)
                void this.saveWorldbookContent(draft);
        }
    }
    syncWorldbookEntryAvailability() {
        const inputs = this.container?.querySelectorAll('[data-worldbook-entry]');
        for (const input of Array.from(inputs ?? [])) {
            if (input.dataset.worldbookName !== this.worldbook.book)
                continue;
            const entry = this.worldbook.entries.find(entry => entry.id === input.dataset.worldbookEntry);
            if (!entry)
                continue;
            input.disabled = Boolean(this.worldbook.loading || this.worldbook.busy || ((!entry.enabled || !entry.activation || !entry.content.trim()) && !input.checked));
            const status = input.closest('.worldbook-entry')?.querySelector('[data-worldbook-entry-status]');
            if (status) {
                status.textContent = !entry.enabled ? '关着，不会发给模型' : !entry.content.trim() ? '里头是空的，不会发' : '';
                status.hidden = !status.textContent;
            }
        }
        const select = this.container?.querySelector('[data-model-action="select-worldbook"]');
        if (select)
            select.disabled = Boolean(this.worldbook.loading || this.worldbook.busy
                || !this.worldbook.entries.some(entry => entry.enabled && entry.activation && entry.content.trim()));
    }
    state() {
        if (!this.settings?.promptOrder.includes(this.selectedKey)) {
            this.selectedKey = this.settings?.promptOrder[0] ?? '';
            this.presetPage = 0;
        }
        const lastPage = Math.max(0, Math.ceil((this.settings?.promptOrder.length ?? 0) / PRESET_PAGE_SIZE) - 1);
        this.presetPage = Math.max(0, Math.min(this.presetPage, lastPage));
        return { saved: this.isSaved(), saving: this.savingSettings, refreshing: this.refresh !== null, selectedKey: this.selectedKey, presetPage: this.presetPage,
            layerPreview: this.preview, worldbook: this.worldbookState(), filterStatus: getContextFilterStatus(),
            importNotice: this.importNotice || undefined, importError: this.importError,
            layout: this.layout, groupTab: this.groupTab, openEntry: this.openEntry, schemeId: this.schemeId, schemeName: this.schemeName,
            worldbookNotice: this.worldbookNotice, worldbookError: this.worldbookError };
    }
    render() {
        this.preserveWorldbookFocus(() => this.renderContent());
    }
    renderContent() {
        if (!this.container)
            return;
        if (!this.settings || this.loadError) {
            this.container.innerHTML = `<p role="alert">${escape(this.loadError)}</p>`;
            return;
        }
        if (this.page === 'model') {
            this.container.innerHTML = modelSettingsView(this.settings, this.state());
            this.syncSave();
            return;
        }
        if (this.page === 'worldbook') {
            this.container.innerHTML = `<div class="image-settings model-settings worldbook-library">
        <section class="config-section">
          <label class="config-field"><span>上传世界书 · JSON · 可多选</span><input type="file" data-worldbook-file accept=".json,application/json" multiple${this.worldbook.busy ? ' disabled' : ''}></label>
          <p class="config-status">一次可以多选好几个世界书 JSON（character_book 格式也认），单本最大 20 MiB。传上来就存在${getHostStore() ? ' TT 扩展数据里' : '这台浏览器里'}，名字撞了会自动另存一份。</p>
          <p class="config-status${this.worldbookError ? ' is-error' : ''}" data-worldbook-status role="status">${escape(this.worldbookNotice)}</p>
        </section>
        <section class="config-section" data-worldbook-mount>${worldbookSettingsView(this.settings, this.worldbookState(), true)}</section>
        <label class="prompt-enable"><input type="checkbox" data-layer-id="worldbook"${this.settings.enabledLayers.includes('worldbook') ? ' checked' : ''}>在预设中启用世界书层</label>
        <button type="button" class="text-button model-feature-link" data-page="model-api">前往模型 API 预设 →</button>
        <div class="model-save-line" data-saved="${this.isSaved()}"><p class="config-status" data-model-status role="status">${this.savingSettings ? '正在自动保存…' : this.isSaved() ? '已自动保存。' : ''}</p></div>
      </div>`;
            return;
        }
        const registered = listFeatureLayers();
        const layers = this.settings.promptOrder.filter(key => key.startsWith('layer:')).map(key => {
            const id = key.slice(6);
            return { id, title: registered.find(layer => layer.id === id)?.title ?? `${id}（眼下用不了）` };
        });
        this.container.innerHTML = `<div class="image-settings model-settings">
      <section class="config-section"><header class="section-heading"><span class="section-index" aria-hidden="true">02</span>
        <h2 class="section-title">预设功能接入</h2><p class="section-description">打开之后，这一层就会按预设左边排好的位子一起发给模型。</p></header>
        <div class="feature-layer-list">${layers.map(layer => `<label class="feature-layer-row"><span>${escape(layer.title)}</span><input type="checkbox" data-layer-id="${escape(layer.id)}"${this.settings.enabledLayers.includes(layer.id) ? ' checked' : ''}></label>`).join('')}</div>
      </section>
      <button type="button" class="text-button model-feature-link" data-page="model-api">返回模型 API 预设 →</button>
      <div class="model-save-line" data-saved="${this.isSaved()}"><p class="config-status" data-model-status role="status"></p></div>
    </div>`;
    }
    showPresetKey(key = this.selectedKey) {
        const index = this.settings?.promptOrder.indexOf(key) ?? -1;
        if (index >= 0)
            this.presetPage = Math.floor(index / PRESET_PAGE_SIZE);
    }
    renderPresetIndex() {
        const index = this.container?.querySelector('.preset-index');
        if (this.settings && index)
            index.outerHTML = presetIndexView(this.settings, this.state());
    }
    renderPreset(revealKey) {
        if (!this.settings || !this.container)
            return;
        const workspace = this.container.querySelector('[data-preset-workspace]');
        if (!workspace)
            return;
        const scroll = workspace.querySelector('[data-preset-list]')?.scrollTop ?? 0;
        this.preserveWorldbookFocus(() => { workspace.innerHTML = presetWorkspaceView(this.settings, this.state()); });
        const list = workspace.querySelector('[data-preset-list]');
        if (list) {
            list.scrollTop = scroll;
            if (revealKey) {
                const row = Array.from(list.querySelectorAll('.preset-row')).find(item => item.dataset.presetKey === revealKey);
                if (row) {
                    const bounds = list.getBoundingClientRect(), rowBounds = row.getBoundingClientRect();
                    if (rowBounds.top < bounds.top)
                        list.scrollTop -= bounds.top - rowBounds.top;
                    else if (rowBounds.bottom > bounds.bottom)
                        list.scrollTop += rowBounds.bottom - bounds.bottom;
                }
            }
        }
    }
    renderSources() {
        if (!this.settings || !this.container)
            return;
        if (this.consoleWorldbook)
            this.renderConsole();
        else if (this.page === 'worldbook') {
            const node = this.container.querySelector('[data-worldbook-settings]');
            if (node)
                this.preserveWorldbookFocus(() => { node.outerHTML = worldbookSettingsView(this.settings, this.worldbookState(), true); });
        }
        else if (this.page === 'model' && this.layout === 'order' && this.selectedKey.startsWith('layer:'))
            this.renderPreset();
    }
    /** Redraw only the category console, keeping keyboard focus on the same control. */
    renderConsole() {
        const node = this.container?.querySelector('[data-preset-groups]');
        if (!this.settings || !node)
            return;
        const root = this.container.getRootNode();
        const active = root.activeElement instanceof HTMLElement && node.contains(root.activeElement) && !root.activeElement.closest('[data-worldbook-settings]') ? root.activeElement : null;
        const keys = ['presetEnabled', 'groupField', 'groupId', 'modelAction', 'entryId', 'entryGroup', 'presetKey'];
        const wanted = active ? keys.map(key => active.dataset[key] ?? '') : null;
        const isWanted = (element) => wanted !== null && keys.every((key, index) => (element.dataset[key] ?? '') === wanted[index]);
        this.preserveWorldbookFocus(() => { node.outerHTML = presetGroupsView(this.settings, this.state()); });
        if (!wanted || wanted.every(value => !value))
            return;
        const next = Array.from(this.container.querySelectorAll('[data-preset-groups] input, [data-preset-groups] select, [data-preset-groups] button')).find(isWanted);
        next?.focus({ preventScroll: true });
    }
    /** Auto groups (from separators) become the player's own before the first edit. */
    ownGroups() {
        const settings = this.settings;
        if (!settings.groups.length)
            settings.groups = deriveGroups(this.orderedEntries());
        return settings.groups;
    }
    orderedEntries() {
        const settings = this.settings;
        const byKey = new Map([...settings.head, ...settings.tail].map(entry => [`prompt:${entry.id}`, entry]));
        return settings.promptOrder.flatMap(key => byKey.get(key) ?? []);
    }
    switchEntry(entry, enabled) {
        entry.enabled = enabled;
        if (enabled)
            exclusiveOff(effectiveGroups(this.settings.groups, this.orderedEntries()).groups, [...this.settings.head, ...this.settings.tail], entry.id);
        if (this.layout === 'groups')
            this.renderConsole();
        else
            this.renderPresetIndex();
    }
    moveEntryToGroup(id, target) {
        const groups = this.ownGroups();
        for (const group of groups)
            group.itemIds = group.itemIds.filter(item => item !== id);
        const group = groups.find(item => item.id === target);
        if (group)
            group.itemIds.push(id);
        this.groupTab = group ? group.id : UNGROUPED_ID;
    }
    addConsoleEntry(groupId) {
        const settings = this.settings;
        if (settings.head.length + settings.tail.length >= MAX_PRESET_ENTRIES)
            throw new Error(`预设最多装 ${MAX_PRESET_ENTRIES} 条，再多塞不下了。`);
        const id = `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
        settings.head.push({ id, name: '新条目', role: 'system', content: '', enabled: true });
        const group = groupId === UNGROUPED_ID ? undefined : this.ownGroups().find(item => item.id === groupId);
        const last = group ? Math.max(-1, ...group.itemIds.map(item => settings.promptOrder.indexOf(`prompt:${item}`))) : -1;
        settings.promptOrder.splice(last >= 0 ? last + 1 : settings.promptOrder.indexOf('input'), 0, `prompt:${id}`);
        group?.itemIds.push(id);
        this.openEntry = id;
        this.renderConsole();
        this.changed();
        this.container?.querySelector('[data-preset-groups] [data-prompt-field="name"]')?.select();
    }
    preserveWorldbookFocus(render) {
        const root = this.container?.getRootNode();
        const active = root?.activeElement;
        const input = active instanceof HTMLInputElement && active.hasAttribute('data-worldbook-entry') ? active : null;
        const editor = active instanceof HTMLTextAreaElement && active.hasAttribute('data-worldbook-content') ? active : null;
        const selection = editor ? [editor.selectionStart, editor.selectionEnd] : null;
        const editorScroll = editor?.scrollTop ?? 0;
        const button = active instanceof HTMLButtonElement && active.closest('[data-worldbook-settings]') ? active : null;
        const scroll = this.container?.querySelector('.worldbook-entry-list')?.scrollTop ?? 0;
        const pickerScroll = this.container?.querySelector('.worldbook-picker-list')?.scrollTop ?? 0;
        const restoring = this.restoringWorldbookFocus;
        this.restoringWorldbookFocus = true;
        try {
            render();
        }
        finally {
            this.restoringWorldbookFocus = restoring;
        }
        const list = this.container?.querySelector('.worldbook-entry-list');
        if (list)
            list.scrollTop = scroll;
        const picker = this.container?.querySelector('.worldbook-picker-list');
        if (picker)
            picker.scrollTop = pickerScroll;
        if (editor && selection) {
            const replacement = this.container?.querySelector('[data-worldbook-content]');
            if (replacement && replacement.dataset.worldbookName === editor.dataset.worldbookName
                && replacement.dataset.worldbookContent === editor.dataset.worldbookContent && !replacement.disabled) {
                replacement.focus({ preventScroll: true });
                replacement.setSelectionRange(selection[0], selection[1]);
                replacement.scrollTop = editorScroll;
            }
            return;
        }
        if (!input && !button)
            return;
        const controls = this.container?.querySelectorAll('[data-worldbook-entry], [data-model-action]');
        const replacement = Array.from(controls ?? []).find(node => input
            ? node.dataset.worldbookEntry === input.dataset.worldbookEntry && node.dataset.worldbookName === input.dataset.worldbookName
            : node.dataset.modelAction === button.dataset.modelAction && node.dataset.entryId === button.dataset.entryId
                && node.dataset.bookName === button.dataset.bookName
                && Boolean(node.closest('.worldbook-picker-list')) === Boolean(button.closest('.worldbook-picker-list')));
        if (replacement && !replacement.disabled)
            replacement.focus({ preventScroll: true });
    }
    message(text, error = false) {
        const status = this.container?.querySelector('[data-model-status]');
        if (status) {
            status.textContent = text;
            status.classList.toggle('is-error', error);
        }
    }
    syncSave() {
        this.syncProtocolCheckboxes();
        const saved = this.isSaved();
        const line = this.container?.querySelector('.model-save-line');
        if (line)
            line.dataset.saved = String(saved);
        const error = this.autoError || (this.settings ? this.sizeModeErrors.get(this.settings.presetProvider) : '');
        const pending = this.saving || this.saveTimer !== 0;
        this.message(isImageSizeModeSaving() ? '正在保存画幅模式…' : pending ? '正在存进去…' : error || (saved ? '已经自动存好了。' : ''), !this.savingSettings && !pending && Boolean(error));
    }
    syncFilterStatus() {
        const node = this.container?.querySelector('[data-context-filter-status]');
        if (!node)
            return;
        const status = getContextFilterStatus();
        node.classList.toggle('is-error', Boolean(status.error));
        node.textContent = status.error || (status.active ? '已经接到酒馆主 API 里遮蔽图片标记了。' : '酒馆主 API 的图片遮蔽现在关着。');
    }
    edit(event) {
        const input = event.target;
        if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement || input instanceof HTMLSelectElement) || !this.settings)
            return;
        const settings = this.settings;
        if (input.hasAttribute('data-model-search')) {
            this.renderModelChoices();
            return;
        }
        if (input.hasAttribute('data-worldbook-filter')) {
            this.worldbookFilter = input.value;
            return;
        }
        if (input instanceof HTMLInputElement && input.hasAttribute('data-worldbook-filter-constant')) {
            this.worldbookFilterConstant = input.checked;
            return;
        }
        if (input instanceof HTMLTextAreaElement && input.hasAttribute('data-worldbook-content')) {
            this.editWorldbookContent(input);
            return;
        }
        if (input instanceof HTMLInputElement && input.hasAttribute('data-worldbook-entry')) {
            this.flushWorldbookEdits();
            const name = input.dataset.worldbookName ?? this.worldbook.book;
            const source = input.dataset.worldbookSource ?? this.worldbook.bookSource ?? 'uploads';
            const id = input.dataset.worldbookEntry;
            if (this.worldbook.busy || name !== this.worldbook.book || source !== (this.worldbook.bookSource ?? 'uploads') || (input.checked && !this.worldbook.entries.some(entry => entry.id === id && entry.enabled && entry.activation && entry.content.trim())))
                return;
            const selected = new Set(settings.worldbooks.find(book => book.name === name && (book.source ?? 'uploads') === source)?.entries ?? []);
            if (input.checked)
                selected.add(id);
            else
                selected.delete(id);
            this.setBookSelection(name, [...selected], source);
            return;
        }
        if (input.hasAttribute('data-scheme-name')) {
            this.schemeName = input.value;
            return;
        }
        if (input instanceof HTMLSelectElement && input.hasAttribute('data-scheme-select')) {
            const scheme = settings.schemes.find(item => item.id === input.value);
            if (!scheme)
                return;
            applyScheme(scheme, [...settings.head, ...settings.tail]);
            this.schemeId = scheme.id;
            this.renderConsole();
            this.changed(0);
            return;
        }
        if (input instanceof HTMLSelectElement && input.dataset.entryGroup) {
            this.moveEntryToGroup(input.dataset.entryGroup, input.value);
            this.renderConsole();
            this.changed(0);
            return;
        }
        if (input.dataset.groupField) {
            const group = this.ownGroups().find(item => item.id === input.dataset.groupId);
            if (!group)
                return;
            if (input.dataset.groupField === 'name') {
                group.name = input.value.slice(0, 128);
                const label = Array.from(this.container.querySelectorAll('.console-tab')).find(tab => tab.dataset.groupId === group.id)?.querySelector('span');
                if (label)
                    label.textContent = group.name;
            }
            else if (input instanceof HTMLInputElement && input.dataset.groupField === 'radio') {
                group.radio = input.checked;
                this.renderConsole();
            }
            this.changed();
            return;
        }
        const field = input.dataset.modelField;
        if (field) {
            switch (field) {
                case 'mode':
                    settings.mode = input.value === 'custom' ? 'custom' : 'tavern';
                    this.maskKey();
                    this.container.querySelector('[data-model-custom]').hidden = settings.mode !== 'custom';
                    this.container.querySelector('[data-model-tavern]').hidden = settings.mode !== 'tavern';
                    break;
                case 'apiFormat':
                    if (isModelApiFormat(input.value)) {
                        settings.apiFormat = input.value;
                        const info = modelApiFormatInfo(input.value);
                        const urlField = this.container?.querySelector('[data-model-field="url"]');
                        if (urlField)
                            urlField.placeholder = info.placeholder;
                        const hint = this.container?.querySelector('[data-model-format-hint]');
                        if (hint)
                            hint.textContent = info.hint;
                    }
                    break;
                case 'url':
                case 'key':
                case 'model':
                case 'presetName':
                    settings[field] = input.value;
                    break;
                case 'parseImageMarkers':
                case 'hideImageContext':
                    settings[field] = input.checked;
                    break;
                case 'maxTokens':
                case 'temperature':
                    settings[field] = input.value === '' ? NaN : Number(input.value);
                    break;
                case 'transport':
                    if (['nonstream', 'stream', 'compatible', 'toolcall'].includes(input.value))
                        settings.transport = input.value;
                    break;
            }
            if (field === 'url' || field === 'key' || field === 'mode' || field === 'apiFormat') {
                this.refresh?.abort();
                this.refresh = null;
                this.syncRefresh();
                if (field !== 'mode') {
                    settings.models = [];
                    this.renderModelPicker();
                }
            }
            if (field === 'model')
                this.renderModelChoices();
        }
        else if (input.dataset.promptField) {
            const id = input.closest('[data-entry-id]')?.dataset.entryId;
            const entry = [...settings.head, ...settings.tail].find(item => item.id === id);
            if (!entry)
                return;
            if (input.dataset.promptField === 'content' || input.dataset.promptField === 'name')
                entry[input.dataset.promptField] = input.value;
            if (input.dataset.promptField === 'role' && ['system', 'user', 'assistant'].includes(input.value))
                entry.role = input.value;
            if (input.dataset.promptField === 'name') {
                for (const node of Array.from(this.container.querySelectorAll('[data-preset-title]'))) {
                    if (node.dataset.presetTitle === `prompt:${entry.id}`)
                        node.textContent = entry.name || '未命名条目';
                }
                this.settings = normalizeSizeProtocolEntries(settings);
                this.syncProtocolCheckboxes();
            }
        }
        else if (input instanceof HTMLInputElement && (input.dataset.presetEnabled || input.dataset.layerId)) {
            const key = input.dataset.presetEnabled ?? `layer:${input.dataset.layerId}`;
            if (key.startsWith('layer:')) {
                const id = key.slice(6);
                settings.enabledLayers = input.checked ? [...new Set([...settings.enabledLayers, id])] : settings.enabledLayers.filter(item => item !== id);
            }
            else {
                const entry = [...settings.head, ...settings.tail].find(item => `prompt:${item.id}` === key);
                if (!entry || entry.marker)
                    return;
                const sizeMode = imageSizeEntryMode(entry);
                if (sizeMode) {
                    void this.changeSizeProtocol(sizeMode, input.checked);
                    return;
                }
                this.switchEntry(entry, input.checked);
            }
        }
        else
            return;
        this.changed();
    }
    async click(event) {
        if (!(event.target instanceof Element) || !this.settings)
            return;
        const button = event.target.closest('[data-model-action]');
        if (!button || button.disabled)
            return;
        const action = button.dataset.modelAction;
        if (action?.includes('worldbook'))
            this.flushWorldbookEdits();
        try {
            if (action === 'toggle-key') {
                const key = this.container.querySelector('[data-model-field="key"]');
                key.type = key.type === 'password' ? 'text' : 'password';
                button.textContent = key.type === 'password' ? '显示' : '隐藏';
                button.setAttribute('aria-pressed', String(key.type === 'text'));
            }
            else if (action === 'choose-model') {
                const model = button.dataset.modelName;
                if (!model || !this.settings.models.includes(model))
                    return;
                this.settings.model = model;
                const input = this.container?.querySelector('[data-model-field="model"]');
                if (input)
                    input.value = model;
                const picker = button.closest('[data-model-picker]');
                if (picker)
                    picker.open = false;
                this.changed(0);
                this.renderModelChoices();
                input?.focus();
            }
            else if (action === 'refresh-models')
                void this.refreshModels();
            else if (action === 'refresh-worldbooks')
                void this.refreshWorldbooks();
            else if (action === 'toggle-worldbook-picker') {
                this.worldbook.pickerOpen = !this.worldbook.pickerOpen;
                this.renderSources();
            }
            else if (action === 'choose-worldbook' || action === 'attach-worldbook') {
                this.chooseWorldbook(button.dataset.bookName ?? '', action === 'attach-worldbook', button.dataset.bookSource ?? 'uploads');
            }
            else if (action === 'detach-worldbook')
                this.detachWorldbook(button.dataset.bookName ?? '', button.dataset.bookSource ?? 'uploads');
            else if (action === 'delete-worldbook')
                void this.removeWorldbook();
            else if (action === 'preview-worldbook-entry') {
                this.worldbook.previewId = button.dataset.entryId;
                this.renderSources();
            }
            else if (action === 'refresh-layer')
                void this.refreshPreview();
            else if (action === 'toggle-preset-layout') {
                this.layout = this.layout === 'order' ? 'groups' : 'order';
                savePresetLayout(this.layout);
                this.render();
                this.loadSelectedSource();
            }
            else if (action === 'group-tab') {
                this.groupTab = button.dataset.groupId ?? '';
                this.openEntry = '';
                this.renderConsole();
                this.loadSelectedSource();
            }
            else if (action === 'open-entry') {
                this.openEntry = this.openEntry === button.dataset.entryId ? '' : button.dataset.entryId ?? '';
                this.renderConsole();
            }
            else if (action === 'add-group') {
                const group = { id: newGroupId(), name: '新分类', itemIds: [] };
                this.ownGroups().push(group);
                this.groupTab = group.id;
                this.openEntry = '';
                this.renderConsole();
                this.changed();
                this.container?.querySelector('[data-group-field="name"]')?.select();
            }
            else if (action === 'delete-group') {
                const groups = this.ownGroups(), index = groups.findIndex(item => item.id === button.dataset.groupId);
                if (index < 0)
                    return;
                groups.splice(index, 1);
                this.groupTab = '';
                this.openEntry = '';
                this.renderConsole();
                this.changed(0);
            }
            else if (action === 'add-group-entry')
                this.addConsoleEntry(button.dataset.groupId ?? UNGROUPED_ID);
            else if (action === 'save-scheme') {
                const name = this.schemeName.trim();
                if (!name)
                    throw new Error('先给方案起个名字。');
                const entries = [...this.settings.head, ...this.settings.tail], captured = captureScheme(name, entries);
                const existing = this.settings.schemes.find(item => item.name === name);
                if (existing)
                    existing.enabledMap = captured.enabledMap;
                else
                    this.settings.schemes.push(captured);
                this.schemeId = existing?.id ?? captured.id;
                this.schemeName = '';
                this.renderConsole();
                this.changed(0);
            }
            else if (action === 'delete-scheme') {
                this.settings.schemes = this.settings.schemes.filter(item => item.id !== button.dataset.schemeId);
                this.schemeId = '';
                this.renderConsole();
                this.changed(0);
            }
            else if (action === 'select-worldbook' || action === 'clear-worldbook') {
                const tavern = this.worldbook.bookSource === 'tavern';
                this.setBookSelection(this.worldbook.book, action === 'clear-worldbook' ? [] : this.worldbook.entries
                    .filter(entry => entry.enabled && entry.activation && entry.content.trim() && !(tavern && entry.activation.constant)).map(entry => entry.id), this.worldbook.bookSource);
            }
            else if (action === 'select-worldbook-constant')
                this.selectWorldbookConstant();
            else if (action === 'check-worldbook-filter' || action === 'add-worldbook-filter' || action === 'uncheck-worldbook-filter') {
                this.quickSelectWorldbook(action);
            }
            else if (action === 'preset-page-previous' || action === 'preset-page-next') {
                this.presetPage += action === 'preset-page-next' ? 1 : -1;
                this.renderPresetIndex();
            }
            else if (action === 'select-preset') {
                this.selectedKey = button.dataset.presetKey;
                this.previewRequest?.abort();
                this.preview = undefined;
                this.showPresetKey();
                this.renderPreset(this.selectedKey);
                this.loadSelectedSource();
            }
            else if (action === 'add-entry') {
                if (this.settings.head.length + this.settings.tail.length >= MAX_PRESET_ENTRIES)
                    throw new Error(`预设最多装 ${MAX_PRESET_ENTRIES} 条，再多塞不下了。`);
                const id = `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
                this.settings.head.push({ id, name: '新条目', role: 'system', content: '', enabled: true });
                const index = this.settings.promptOrder.indexOf(this.selectedKey);
                this.selectedKey = `prompt:${id}`;
                this.settings.promptOrder.splice(index < 0 ? this.settings.promptOrder.length : index + 1, 0, this.selectedKey);
                this.showPresetKey();
                this.renderPreset(this.selectedKey);
                this.changed();
                this.container?.querySelector('[data-prompt-field="name"]')?.focus();
            }
            else if (action === 'move-up' || action === 'move-down' || action === 'remove-entry') {
                const key = button.dataset.presetKey, order = this.settings.promptOrder;
                const index = order.indexOf(key);
                if (index < 0)
                    return;
                if (action === 'remove-entry') {
                    if (!key.startsWith('prompt:'))
                        return;
                    this.settings.head = this.settings.head.filter(item => `prompt:${item.id}` !== key);
                    this.settings.tail = this.settings.tail.filter(item => `prompt:${item.id}` !== key);
                    order.splice(index, 1);
                    for (const group of this.settings.groups)
                        group.itemIds = group.itemIds.filter(id => `prompt:${id}` !== key);
                    if (this.layout === 'groups') {
                        this.openEntry = '';
                        this.renderConsole();
                        this.changed();
                        return;
                    }
                    if (this.selectedKey === key) {
                        this.selectedKey = order[Math.min(index, order.length - 1)];
                        this.showPresetKey();
                    }
                }
                else {
                    const next = index + (action === 'move-up' ? -1 : 1);
                    if (next < 0 || next >= order.length)
                        return;
                    [order[index], order[next]] = [order[next], order[index]];
                    this.showPresetKey(key);
                }
                this.renderPreset(action === 'remove-entry' ? this.selectedKey : key);
                this.changed();
                this.loadSelectedSource();
            }
        }
        catch (error) {
            this.message(error.message, true);
        }
    }
    /** Entries whose name contains any comma/space separated term from the quick box. */
    worldbookMatches() {
        const terms = this.worldbookFilter.split(/[,，、\s]+/).map(term => term.trim().toLowerCase()).filter(Boolean);
        if (!terms.length)
            return [];
        const tavern = (this.worldbook.bookSource ?? 'uploads') === 'tavern';
        return this.worldbook.entries.filter(entry => entry.enabled && entry.activation && entry.content.trim()
            && terms.some(term => entry.name.toLowerCase().includes(term))
            && (this.worldbookFilterConstant || !tavern || !entry.activation.constant));
    }
    quickSelectWorldbook(action) {
        if (!this.settings || this.worldbook.busy)
            return;
        const terms = this.worldbookFilter.split(/[,，、\s]+/).map(term => term.trim()).filter(Boolean);
        if (!terms.length) {
            this.worldbookMessage('先在框里填几个字，比如“角色”“开场”。', true);
            return;
        }
        const matches = this.worldbookMatches().map(entry => entry.id);
        const current = this.settings.worldbooks.find(book => book.name === this.worldbook.book
            && (book.source ?? 'uploads') === (this.worldbook.bookSource ?? 'uploads'))?.entries ?? [];
        const next = action === 'uncheck-worldbook-filter'
            ? current.filter(id => !matches.includes(id))
            : action === 'add-worldbook-filter' ? [...new Set([...current, ...matches])] : matches;
        this.setBookSelection(this.worldbook.book, next, this.worldbook.bookSource);
        const label = terms.join('、');
        this.worldbookMessage(action === 'uncheck-worldbook-filter'
            ? `从挂载里取消了 ${current.length - next.length} 条名称含“${label}”的条目。`
            : `现在勾着 ${next.length} 条，其中名称含“${label}”的 ${matches.length} 条。`);
    }
    selectWorldbookConstant() {
        if (!this.settings || this.worldbook.busy)
            return;
        const constants = this.worldbook.entries.filter(entry => entry.enabled && entry.activation?.constant && entry.content.trim()).map(entry => entry.id);
        const current = this.settings.worldbooks.find(book => book.name === this.worldbook.book
            && (book.source ?? 'uploads') === (this.worldbook.bookSource ?? 'uploads'))?.entries ?? [];
        this.setBookSelection(this.worldbook.book, [...new Set([...current, ...constants])], this.worldbook.bookSource);
        this.worldbookMessage(`把 ${constants.length} 条蓝灯常开条目也勾上了。`);
    }
    setBookSelection(name, entries, source = 'uploads') {
        if (!name || !this.settings)
            return;
        const books = this.settings.worldbooks, index = books.findIndex(book => book.name === name && (book.source ?? 'uploads') === source);
        if (index >= 0) {
            if (entries.length)
                books[index].entries = entries;
            else
                books.splice(index, 1);
        }
        else if (entries.length)
            books.push({ name, entries, ...(source === 'tavern' ? { source } : {}) });
        this.renderSources();
        this.changed(0);
        if (this.page === 'model')
            void this.refreshPreview();
    }
    chooseWorldbook(name, attach, source = 'uploads') {
        if (!this.settings || this.worldbook.busy || !name || (attach && this.worldbook.loading))
            return;
        const mounted = this.settings.worldbooks.some(book => book.name === name && (book.source ?? 'uploads') === source && book.entries.length);
        const listed = source === 'tavern' ? (this.worldbook.tavern ?? []).some(book => book.name === name) : this.worldbook.names.includes(name);
        if (!listed && !mounted)
            return;
        // The picker keys books by name; the same name on both sides would be ambiguous.
        if (attach && !mounted && this.settings.worldbooks.some(book => book.name === name && (book.source ?? 'uploads') !== source && book.entries.length)) {
            throw new Error(`画匣书库和酒馆里都有叫“${name}”的书，先取消挂载同名的其它那本再挂。`);
        }
        if (attach && !mounted && this.settings.worldbooks.length >= 100)
            throw new Error('一次最多挂 100 本世界书，实在挂不下啦。');
        this.worldbook.book = name;
        this.worldbook.bookSource = source;
        this.worldbook.previewId = undefined;
        this.worldbook.pickerOpen = false;
        void this.refreshWorldbooks(false, attach && !mounted);
        this.container?.querySelector('[data-model-action="toggle-worldbook-picker"]')?.focus({ preventScroll: true });
    }
    detachWorldbook(name, source = 'uploads') {
        if (!this.settings || this.worldbook.busy || !this.settings.worldbooks.some(book => book.name === name && (book.source ?? 'uploads') === source))
            return;
        const current = this.worldbook.book === name && (this.worldbook.bookSource ?? 'uploads') === source;
        if (current) {
            this.bookRequest?.abort();
            this.bookRequest = null;
            const next = this.settings.worldbooks.find(book => !(book.name === name && (book.source ?? 'uploads') === source) && book.entries.length);
            this.worldbook.book = next?.name ?? '';
            this.worldbook.bookSource = next?.source ?? 'uploads';
            this.worldbook.entries = [];
            this.worldbook.loading = false;
            this.worldbook.error = '';
            this.worldbook.previewId = undefined;
            if (!this.worldbook.book)
                this.worldbook.pickerOpen = true;
        }
        this.setBookSelection(name, [], source);
        if (current && this.worldbook.book)
            void this.refreshWorldbooks(false);
        this.container?.querySelector('[data-model-action="toggle-worldbook-picker"]')?.focus({ preventScroll: true });
    }
    loadSelectedSource() {
        if (this.page === 'worldbook' || this.consoleWorldbook || (this.page === 'model' && this.layout === 'order' && this.selectedKey === 'layer:worldbook'))
            void this.refreshWorldbooks(!this.booksLoaded);
        if (this.page === 'model' && this.layout === 'order' && this.selectedKey.startsWith('layer:'))
            void this.refreshPreview();
    }
    async refreshWorldbooks(reloadNames = true, attach = false) {
        if (!this.container || !this.settings)
            return;
        this.bookRequest?.abort();
        const controller = new AbortController();
        this.bookRequest = controller;
        const settings = this.settings;
        this.worldbook = { ...this.worldbook, entries: [], loading: true, error: '' };
        this.renderSources();
        try {
            if (reloadNames || !this.booksLoaded) {
                const names = await listWorldbooks(controller.signal);
                controller.signal.throwIfAborted();
                this.worldbook.names = names;
                this.booksLoaded = true;
                if (tavernWorldbooksAvailable()) {
                    try {
                        this.worldbook.tavern = await listTavernWorldbooks(controller.signal);
                        this.worldbook.tavernError = '';
                    }
                    catch (error) {
                        if (controller.signal.aborted)
                            throw error;
                        this.worldbook.tavern = [];
                        this.worldbook.tavernError = error instanceof Error ? error.message : '酒馆里的世界书没读出来。';
                    }
                }
                else
                    this.worldbook.tavernAvailable = false;
            }
            const mounted = this.settings.worldbooks.find(book => book.entries.length);
            if (!this.worldbook.book && mounted) {
                this.worldbook.book = mounted.name;
                this.worldbook.bookSource = mounted.source ?? 'uploads';
            }
            this.worldbook.book ||= this.worldbook.names[0] ?? '';
            const name = this.worldbook.book, source = this.worldbook.bookSource ?? 'uploads';
            const entries = name ? await readWorldbook(name, controller.signal, source) : [];
            controller.signal.throwIfAborted();
            if (this.bookRequest !== controller || this.settings !== settings || this.worldbook.book !== name)
                return;
            this.worldbook.entries = entries;
            for (const entry of entries) {
                const key = JSON.stringify([name, entry.id]), draft = this.worldbookDrafts.get(key);
                if (draft && !draft.saving && draft.content === draft.savedContent)
                    this.worldbookDrafts.delete(key);
            }
            if (attach && !settings.worldbooks.some(book => book.name === name && (book.source ?? 'uploads') === source && book.entries.length)) {
                // Tavern books: blue-light entries are opt-in, so attaching starts with the keyword ones.
                const usable = entries.filter(entry => entry.enabled && entry.activation && entry.content.trim());
                const ids = usable.filter(entry => !(source === 'tavern' && entry.activation.constant)).map(entry => entry.id);
                if (!ids.length)
                    throw new Error(usable.length
                        ? '这本书里全是蓝灯常开条目，默认不自动勾；在下面列表里自己挑几条，或者点“连蓝灯一起 / 勾上全部常开”。'
                        : entries.some(entry => !entry.activation)
                            ? '这本书缺了激活规则，找回原文件再导一遍试试。' : '这本书里头是空的，找不到能挂的条目。');
                this.setBookSelection(name, ids, source);
            }
        }
        catch (error) {
            if (!controller.signal.aborted)
                this.worldbook.error = error instanceof Error ? error.message : '世界书没读出来。';
        }
        finally {
            if (this.bookRequest === controller && !controller.signal.aborted) {
                this.bookRequest = null;
                this.worldbook.loading = false;
                this.renderSources();
            }
        }
    }
    async refreshPreview() {
        if (!this.settings || !this.container || this.page !== 'model' || this.layout !== 'order' || !this.selectedKey.startsWith('layer:'))
            return;
        this.previewRequest?.abort();
        const controller = new AbortController();
        this.previewRequest = controller;
        const key = this.selectedKey;
        this.preview = { key, text: '', loading: true };
        this.renderPreset();
        try {
            const settings = structuredClone(this.settings);
            const snapshot = key === 'layer:worldbook' ? await captureLatestAssistant() : null;
            controller.signal.throwIfAborted();
            const messages = await featureLayerMessages(key.slice(6), settings, { messages: [], sourceText: snapshot?.text ?? '', signal: controller.signal });
            if (snapshot) {
                try {
                    await assertChatSnapshot(snapshot);
                }
                catch {
                    throw new Error('刚才聊天翻页或正文变了，点一下刷新重新看世界书预览吧。');
                }
            }
            controller.signal.throwIfAborted();
            this.preview = { key, text: messages.map(message => message.content).join('\n\n'), loading: false };
        }
        catch (error) {
            if (!controller.signal.aborted)
                this.preview = { key, text: '', loading: false, error: error instanceof Error ? error.message : '这段内容没读出来。' };
        }
        finally {
            if (this.previewRequest === controller && !controller.signal.aborted) {
                this.previewRequest = null;
                if (this.selectedKey === key)
                    this.renderPreset();
            }
        }
    }
    presetMessage(text, error = false) {
        this.importNotice = text;
        this.importError = error;
        const status = this.container?.querySelector('[data-preset-status]');
        if (status) {
            status.textContent = text;
            status.classList.toggle('is-error', error);
        }
    }
    worldbookMessage(text, error = false) {
        this.worldbookNotice = text;
        this.worldbookError = error;
        const status = this.container?.querySelector('[data-worldbook-status]');
        if (status) {
            status.textContent = text;
            status.classList.toggle('is-error', error);
        }
        const input = this.container?.querySelector('[data-worldbook-file]');
        if (input)
            input.disabled = Boolean(this.worldbook.busy);
    }
    async importWorldbookFiles(input) {
        const files = Array.from(input.files ?? []);
        input.value = '';
        if (!files.length || !this.settings || this.worldbook.busy)
            return;
        const signal = this.listeners?.signal, provider = this.settings.presetProvider;
        const imported = [], failures = [];
        this.bookRequest?.abort();
        this.bookRequest = null;
        this.worldbook.loading = false;
        this.worldbook.busy = true;
        this.worldbookMessage(`准备导入 ${files.length} 个世界书文件…`);
        this.renderSources();
        try {
            // Read and store one book at a time; a bad file does not discard successful imports.
            for (const [index, file] of files.entries()) {
                if (signal?.aborted)
                    break;
                this.worldbookMessage(`正在导入 ${index + 1}/${files.length}：“${file.name}”…`);
                try {
                    if (file.size > 20 * 1024 * 1024)
                        throw new Error('这本世界书太大了，得控制在 20 MiB 以内。');
                    const source = await file.text();
                    if (signal?.aborted)
                        break;
                    let value;
                    try {
                        value = JSON.parse(source.replace(/^\uFEFF/, ''));
                    }
                    catch {
                        throw new Error('这个文件不是合法的 JSON，是不是选错了或下坏了？');
                    }
                    // An in-progress write finishes even if the page closes; count it once confirmed.
                    imported.push(await importWorldbook(value, file.name));
                }
                catch (error) {
                    failures.push(`“${file.name}”：${error instanceof Error ? error.message : '打不开这个文件。'}`);
                }
            }
        }
        finally {
            if (!signal?.aborted && this.settings?.presetProvider === provider && imported.length) {
                this.worldbook.book = imported.at(-1);
                this.worldbook.previewId = undefined;
            }
            const remaining = files.length - imported.length - failures.length;
            const summary = `${remaining ? '导入停下来了' : '导入弄好了'}：进了 ${imported.length} 本，没成的有 ${failures.length} 个文件。`
                + (remaining ? `还剩 ${remaining} 个没来得及导，待会重选就行。` : '')
                + (imported.length ? `进书库了：${imported.map(name => `“${name}”`).join('、')}。下面勾好想挂的书或条目就会自动存上。` : '')
                + (failures.length ? `失败详情：${failures.join('；')}` : '');
            this.worldbook.busy = false;
            this.booksLoaded = false;
            this.worldbookMessage(summary, failures.length > 0);
            this.loadSelectedSource();
        }
    }
    async removeWorldbook() {
        const name = this.worldbook.book;
        // Tavern books are never deleted from here.
        if (!name || (this.worldbook.bookSource ?? 'uploads') !== 'uploads' || !this.settings || this.saving || this.worldbook.busy || !this.worldbook.names.includes(name))
            return;
        if (!window.confirm(`真要删掉传上来的“${name}”？上面挂着的条目也会一并撤掉。`))
            return;
        this.worldbook.busy = true;
        this.worldbookMessage('正把它从书库里删掉…');
        this.renderSources();
        try {
            // Detach first: a failed deletion can leave a book available for re-selection,
            // but must never leave saved references that could match a later re-upload.
            await detachStoredWorldbook(name);
            for (const draft of this.presetDrafts.values())
                draft.preset.worldbooks = draft.preset.worldbooks.filter(book => book.name !== name);
            if (this.saved) {
                const saved = JSON.parse(this.saved);
                saved.worldbooks = saved.worldbooks.filter(book => book.name !== name);
                this.saved = JSON.stringify(saved);
            }
            this.setBookSelection(name, []);
            await deleteWorldbook(name);
            if (this.worldbook.book === name) {
                this.worldbook.book = '';
                this.worldbook.entries = [];
                this.worldbook.previewId = undefined;
            }
            this.worldbookMessage(`“${name}”已经删掉了。`);
        }
        catch (error) {
            this.worldbookMessage(`没删成：${error instanceof Error ? error.message : '世界书这会儿删不掉。'}`, true);
        }
        finally {
            this.worldbook.busy = false;
            this.booksLoaded = false;
            this.worldbookMessage(this.worldbookNotice, this.worldbookError);
            this.loadSelectedSource();
        }
    }
    async importPresetFile(input) {
        const file = input.files?.[0];
        input.value = '';
        if (!file || !this.settings)
            return;
        if (this.savingSettings) {
            this.presetMessage('刚改的还在往里存呢，等一秒存完再导预设吧。');
            return;
        }
        const request = ++this.importRequest, revision = this.draftRevision, settings = this.settings, signal = this.listeners?.signal;
        this.presetMessage('正拆开这份预设来看…');
        try {
            if (file.size > MAX_PRESET_BYTES)
                throw new Error('预设文件太大了，得在 2 MiB 以内。');
            const source = await file.text();
            if (request !== this.importRequest || signal?.aborted || this.page !== 'model')
                return;
            if (revision !== this.draftRevision || settings !== this.settings)
                throw new Error('刚读一半你又改了配置，重新选一次文件吧。');
            const imported = importModelPreset(source, file.name.replace(/\.json$/i, ''));
            const layers = settings.promptOrder.filter(key => key.startsWith('layer:')).map(key => key.slice(6));
            this.settings = normalizeSizeProtocolEntries({ ...settings, presetName: imported.presetName, head: imported.head, tail: imported.tail,
                groups: imported.groups, schemes: imported.schemes,
                promptOrder: createPromptOrder(imported.head, imported.tail, layers) });
            this.selectedKey = this.settings.promptOrder[0];
            this.presetPage = 0;
            this.previewRequest?.abort();
            this.preview = undefined;
            const warnings = imported.warnings.slice(0, 5).join(' ');
            const warningCount = imported.warnings.length > 5 ? `（一共 ${imported.warnings.length} 条小提醒，这里只挑前 5 条给你看。）` : '';
            this.importNotice = `已经换成“${imported.presetName || '未命名预设'}”，一共 ${imported.head.length + imported.tail.length} 条，自动存好啦。${warnings}${warningCount}`;
            this.importError = false;
            this.render();
            this.changed(0);
            this.loadSelectedSource();
        }
        catch (error) {
            if (request === this.importRequest && !signal?.aborted)
                this.presetMessage(`预设没导进来，原来那套都好好的没动：${error instanceof Error ? error.message : '打不开这个文件。'}`, true);
        }
    }
    renderModelChoices() {
        if (!this.settings)
            return;
        const choices = this.container?.querySelector('[data-model-choices]');
        const search = this.container?.querySelector('[data-model-search]');
        if (choices)
            choices.innerHTML = modelChoicesView(this.settings, search?.value);
    }
    renderModelPicker() {
        if (!this.settings)
            return;
        const host = this.container?.querySelector('[data-model-picker-host]');
        if (host) {
            host.hidden = !this.settings.models.length;
            host.innerHTML = modelPickerView(this.settings);
        }
    }
    syncRefresh() {
        const button = this.container?.querySelector('[data-model-action="refresh-models"]');
        if (button) {
            button.disabled = this.refresh !== null;
            button.textContent = this.refresh ? '刷新中…' : '刷新列表';
        }
    }
    async refreshModels() {
        if (this.refresh || !this.settings || this.settings.mode !== 'custom')
            return;
        const controller = new AbortController();
        this.refresh = controller;
        this.syncRefresh();
        this.message('正在拉取模型列表…');
        try {
            const models = await fetchModelList({ apiFormat: this.settings.apiFormat, url: this.settings.url, key: this.settings.key }, controller.signal);
            if (controller.signal.aborted || this.refresh !== controller)
                return;
            this.settings.models = models;
            this.renderModelPicker();
            this.changed(0);
            this.message(models.length ? `拉到 ${models.length} 个模型，点选或者自己手填都行。` : '对面没吐出模型列表，自己手填模型名吧。');
        }
        catch (error) {
            if (!controller.signal.aborted)
                this.message(error.message, true);
        }
        finally {
            if (this.refresh === controller) {
                this.refresh = null;
                this.syncRefresh();
            }
        }
    }
}
