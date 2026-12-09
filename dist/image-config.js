import { loadImageSettings, saveImageSettings, switchImageProvider } from './image-settings.js';
import { aspectParameters, imageSettingsView, OPENAI_SIZE_PRESETS } from './image-view.js';
import { isNaiMediumEffort, NAI_SIZE_PRESETS, validateImageConnection } from './novelai.js';
import { fetchOpenAIImageModels, validateOpenAIImageConnection, OPENAI_IMAGE_26_MODELS, supportsOpenAIImageComplexity, openAIImageComplexityHint } from './openai-image.js';
import { fetchGeminiImageModels } from './gemini-image.js';
import { fetchGrokImageModels, validateGrokConnection } from './grok-image.js';
import { VibePanel } from './vibe-panel.js';
import { PreciseReferencePanel } from './precise-reference-panel.js';
import { countActivePreciseReferences, onPreciseReferencesChanged, preciseReferenceSupport } from './precise-reference.js';
import { loadVibes, onVibesChanged, vibeSupport } from './vibe-transfer.js';
import { generateConfiguredImage } from './image-provider.js';
import { imageFileExtension } from './raster-image.js';
import { imageChatContext } from './chat-host.js';
import { saveImageHistory, onImageHistoryChanged } from './image-history.js';
import { emitPetEvent, petEnd, petFault, petTaskId } from './pet-events.js';
import { isImageSizeModeSaving, loadModelSettings, saveImageSizeMode } from './model-settings.js';
import { imageSizeMode } from './image-size-mode.js';
/** Check one draft connection the same way the matching provider will send it. */
function validateConnectionFor(settings, connection) {
    if (settings.provider === 'novelai')
        return validateImageConnection(connection);
    if (settings.provider === 'grok')
        return validateGrokConnection(connection);
    if (settings.provider === 'gemini') {
        if (connection.channel === 'custom' || settings.geminiParameters.protocol === 'openai')
            return validateOpenAIImageConnection(connection);
        const key = connection.key.trim().replace(/^Bearer\s+/i, '');
        if (!key || /[^\x21-\x7e]/.test(key))
            throw new Error('API 密钥没填或者里面夹了空格、中文等非法字符。');
        return { channel: 'official', url: '', key, appendSuffix: connection.appendSuffix };
    }
    return validateOpenAIImageConnection(connection);
}
const OFFICIAL_NAMES = {
    novelai: 'NovelAI 官方', openai: 'OpenAI 官方', gemini: 'Google 官方', grok: 'xAI 官方',
};
function newId() {
    return `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
}
export class ImageConfig {
    settings = null;
    loadError = '';
    connection = { channel: 'official', url: '', key: '', appendSuffix: true };
    connectionId = '';
    connectionName = '';
    artistName = '';
    container = null;
    listeners = null;
    request = null;
    modelRequest = null;
    modelOptions = [];
    moreProviders = false;
    advancedOpen = false;
    advancedTab = null;
    advancedBadge = '';
    vibePanel = null;
    precisePanel = null;
    stopRefBadges = [
        onPreciseReferencesChanged(() => { void this.refreshAdvancedBadge(); }),
        onVibesChanged(() => { void this.refreshAdvancedBadge(); }),
    ];
    imageUrl = '';
    imageRecord = null;
    stopImageHistory = onImageHistoryChanged(change => {
        const record = this.imageRecord;
        if (!record || !(change.deletedIds?.includes(record.id) || change.before !== undefined && record.createdAt < change.before))
            return;
        if (this.imageUrl)
            URL.revokeObjectURL(this.imageUrl);
        this.imageUrl = '';
        this.imageRecord = null;
        if (!this.request)
            this.generationMessage = '本机旧图已经清过了。';
        this.syncGeneration();
    });
    imageFilename = 'witch-paintbox.png';
    generationMessage = '';
    generationFailed = false;
    generationPhase = 'queued';
    writing = false;
    pendingSaves = 0;
    saveRevision = 0;
    /** Connection edits save themselves shortly after typing stops. */
    connectionTimer = 0;
    connectionSaving = null;
    connectionError = '';
    /** The draft was applied but the storage write failed; keep retrying on the next edit or flush. */
    connectionWriteFailed = false;
    /** The profile name was filled in for the player, so it follows the URL until they name it. */
    autoNamed = false;
    get hasPendingWrites() { return this.writing || this.pendingSaves > 0 || this.connectionTimer !== 0 || this.connectionSaving !== null; }
    constructor() {
        this.reloadSaved();
    }
    reloadSaved(artistsOnly = false) {
        this.cancelModelRefresh();
        if (artistsOnly && this.settings) {
            const saved = loadImageSettings(this.settings.provider);
            this.settings = { ...this.settings, artists: saved.artists, positive: saved.positive, negative: saved.negative, activeArtistId: saved.activeArtistId };
            this.artistName = saved.artists.find(item => item.id === saved.activeArtistId)?.name ?? '';
            this.render();
            return;
        }
        const previousProvider = this.settings?.provider;
        this.clearConnectionTimer();
        this.connectionError = '';
        this.connectionWriteFailed = false;
        this.autoNamed = false;
        this.settings = null;
        this.loadError = '';
        this.connection = { channel: 'official', url: '', key: '', appendSuffix: true };
        this.modelOptions = [];
        this.connectionId = this.connectionName = this.artistName = '';
        try {
            this.settings = loadImageSettings();
            if (previousProvider && previousProvider !== this.settings.provider) {
                this.request?.abort();
                this.clearOutput();
            }
            this.connection = { ...this.settings.connection };
            this.modelOptions = [...this.settings.models];
            this.connectionId = this.settings.activeConnectionId;
            this.connectionName = this.settings.connectionProfiles.find(item => item.id === this.connectionId)?.name ?? '';
            this.artistName = this.settings.artists.find(item => item.id === this.settings.activeArtistId)?.name ?? '';
        }
        catch (error) {
            this.loadError = error.message;
        }
        this.render();
    }
    mount(container) {
        this.unmount();
        this.container = container;
        this.listeners = new AbortController();
        const { signal } = this.listeners;
        container.addEventListener('input', event => this.edit(event), { signal });
        container.addEventListener('change', event => { void this.select(event); }, { signal });
        container.addEventListener('click', event => { void this.click(event); }, { signal });
        window.addEventListener('witch-paintbox:model-settings-changed', () => this.syncImageSizeMode(), { signal });
        window.addEventListener('witch-paintbox:image-size-mode-saving', () => this.syncImageSizeMode(), { signal });
        this.render();
    }
    unmount() {
        this.flushConnection();
        this.maskKey();
        this.cancelModelRefresh();
        this.listeners?.abort();
        this.container = null;
    }
    maskKey() {
        const input = this.container?.querySelector('[data-connection="key"]');
        if (input)
            input.type = 'password';
        const toggle = this.container?.querySelector('[data-action="toggle-key"]');
        if (toggle) {
            toggle.textContent = '显示';
            toggle.setAttribute('aria-pressed', 'false');
        }
    }
    destroy() {
        this.vibePanel?.destroy();
        this.precisePanel?.destroy();
        this.stopRefBadges.forEach(stop => stop());
        this.stopImageHistory();
        this.unmount();
        this.request?.abort();
        if (this.imageUrl)
            URL.revokeObjectURL(this.imageUrl);
    }
    isConnectionSaved() {
        if (this.connectionWriteFailed)
            return false;
        const profile = this.settings?.connectionProfiles.find(item => item.id === this.connectionId);
        return !!profile && profile.name === this.connectionName.trim()
            && profile.channel === this.connection.channel && profile.url === this.connection.url
            && profile.appendSuffix === this.connection.appendSuffix
            && profile.key === this.connection.key && this.settings?.activeConnectionId === profile.id;
    }
    activeAdvancedTab() {
        if (this.advancedTab)
            return this.advancedTab;
        const model = this.settings?.parameters.model ?? '';
        return preciseReferenceSupport(model).supported ? 'precise' : 'vibe';
    }
    async refreshAdvancedBadge() {
        if (!this.settings || this.settings.provider !== 'novelai') {
            this.advancedBadge = '';
            return;
        }
        const model = this.settings.parameters.model;
        const parts = [];
        const preciseCount = await countActivePreciseReferences(model);
        if (preciseCount)
            parts.push(`精准参考 ${preciseCount}`);
        if (vibeSupport(model) !== 'unavailable') {
            try {
                const vibeCount = (await loadVibes()).items.filter(item => item.enabled).length;
                if (vibeCount)
                    parts.push(`氛围 ${vibeCount}`);
            }
            catch { /* Ignore read error for badge. */ }
        }
        this.advancedBadge = parts.join(' · ');
        const badge = this.container?.querySelector('[data-advanced-badge]');
        if (badge) {
            badge.textContent = this.advancedBadge;
            badge.hidden = !this.advancedBadge;
        }
    }
    render() {
        if (!this.container)
            return;
        if (!this.settings) {
            const message = document.createElement('p');
            message.setAttribute('role', 'alert');
            message.textContent = this.loadError;
            this.container.replaceChildren(message);
            return;
        }
        this.container.innerHTML = imageSettingsView({ ...this.settings, connection: this.connection, activeConnectionId: this.connectionId, models: this.modelOptions }, {
            connectionName: this.connectionName, artistName: this.artistName, connectionSaved: this.isConnectionSaved(),
            refreshing: this.modelRequest !== null, moreOpen: this.moreProviders,
            advancedOpen: this.advancedOpen, advancedTab: this.activeAdvancedTab(), advancedBadge: this.advancedBadge,
        });
        this.mountAdvanced();
        void this.refreshAdvancedBadge();
        this.syncParameters();
        this.syncOpenAIComplexity();
        this.syncImageSizeMode();
        this.syncGeneration();
    }
    message(area, text, error = false) {
        const node = this.container?.querySelector(`[data-${area}-status]`);
        if (!node)
            return;
        node.textContent = text;
        node.classList.toggle('is-error', error);
    }
    async persist(area) {
        const settings = this.settings;
        const revision = ++this.saveRevision;
        this.pendingSaves++;
        try {
            await saveImageSettings(structuredClone(settings));
            if (revision === this.saveRevision && this.settings === settings)
                this.message(area, '存好啦。');
        }
        catch (error) {
            if (revision === this.saveRevision && this.settings === settings)
                this.message(area, error.message, true);
        }
        finally {
            this.pendingSaves--;
        }
    }
    async write(action) {
        if (this.writing)
            return;
        this.writing = true;
        const controls = Array.from(this.container?.querySelectorAll('input, select, textarea, button') ?? []);
        const disabled = controls.map(control => control.disabled);
        controls.forEach(control => { control.disabled = true; });
        try {
            await action();
        }
        finally {
            this.writing = false;
            controls.forEach((control, index) => { if (control.isConnected)
                control.disabled = disabled[index]; });
            this.syncProviderButtons();
            this.syncImageSizeMode();
        }
    }
    edit(event) {
        if (this.writing)
            return;
        const field = event.target;
        if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement))
            return;
        const settings = this.settings;
        const connectionField = field.dataset.connection;
        if (connectionField === 'appendSuffix' && field instanceof HTMLInputElement) {
            this.cancelModelRefresh();
            if (this.connection.appendSuffix !== field.checked)
                this.clearModels();
            this.connection.appendSuffix = field.checked;
            this.scheduleConnection(0);
            return;
        }
        if (connectionField === 'channel' || connectionField === 'url' || connectionField === 'key') {
            this.cancelModelRefresh();
            if (this.connection[connectionField] !== field.value)
                this.clearModels();
            if (connectionField === 'channel')
                this.connection.channel = field.value === 'custom' ? 'custom' : 'official';
            else
                this.connection[connectionField] = field.value;
            this.scheduleConnection(connectionField === 'channel' ? 0 : 700);
            return;
        }
        if (field.dataset.field === 'connectionName') {
            this.connectionName = field.value;
            this.autoNamed = false;
            this.scheduleConnection(700);
            return;
        }
        if (field.dataset.field === 'artistName') {
            this.artistName = field.value;
            return;
        }
        if (field.dataset.field === 'referenceImages' && field instanceof HTMLInputElement) {
            settings.referenceImages = field.checked;
            void this.persist('settings');
            return;
        }
        if (field.dataset.field === 'comicStripConflictingNegative' && field instanceof HTMLInputElement) {
            settings.comicStripConflictingNegative = field.checked;
            void this.persist('artist');
            return;
        }
        if (field.dataset.field === 'comicArtistWeight' && field instanceof HTMLInputElement) {
            if (field.value.trim() === '' || !field.checkValidity())
                return;
            const weight = Number(field.value);
            if (!Number.isFinite(weight) || weight < 0 || weight > 1)
                return;
            settings.comicArtistWeight = Math.round(weight * 100) / 100;
            void this.persist('artist');
            return;
        }
        if (field.dataset.field === 'positive' || field.dataset.field === 'negative') {
            settings[field.dataset.field] = field.value;
            void this.persist('artist');
            return;
        }
        const parameter = field.dataset.parameter;
        if (settings.provider === 'gemini' || settings.provider === 'grok') {
            if (parameter)
                this.editAspect(settings, parameter, field.value);
            return;
        }
        const parameters = settings.provider === 'openai' ? settings.openaiParameters : settings.parameters;
        if (!parameter || !Object.hasOwn(parameters, parameter))
            return;
        if (parameter === 'width' || parameter === 'height')
            this.syncSizePreset();
        if (field instanceof HTMLInputElement && !field.checkValidity())
            return;
        if (settings.provider === 'openai') {
            switch (parameter) {
                case 'model':
                    settings.openaiParameters.model = field.value;
                    this.syncOpenAIComplexity();
                    break;
                case 'complexity':
                    settings.openaiParameters.complexity = field.value;
                    break;
                case 'quality':
                    settings.openaiParameters.quality = field.value;
                    break;
                case 'width':
                case 'height':
                    if (field.value === '')
                        return;
                    settings.openaiParameters[parameter] = Number(field.value);
                    break;
            }
            void this.persist('settings');
            return;
        }
        switch (parameter) {
            case 'model':
            case 'sampler':
            case 'noiseSchedule':
                settings.parameters[parameter] = field.value;
                if (parameter === 'model') {
                    this.vibePanel?.setModel(field.value);
                    this.precisePanel?.setModel(field.value);
                    void this.refreshAdvancedBadge();
                }
                break;
            case 'sm':
            case 'smDyn':
                settings.parameters[parameter] = field.checked;
                break;
            case 'width':
            case 'height':
            case 'steps':
            case 'scale':
            case 'seed':
            case 'cfgRescale':
                if (field.value === '')
                    return;
                settings.parameters[parameter] = Number(field.value);
                break;
        }
        this.syncParameters();
        void this.persist('settings');
    }
    editAspect(settings, parameter, value) {
        const target = (settings.provider === 'gemini' ? settings.geminiParameters : settings.grokParameters);
        if (!Object.hasOwn(target, parameter) || target[parameter] === value)
            return;
        target[parameter] = value;
        if (parameter === 'protocol') {
            // Protocol changes the URL suffix and the model list endpoint; redraw and drop stale lists.
            this.cancelModelRefresh();
            this.clearModels();
            this.render();
            this.message('settings', '接口协议切好了；如果是走中转站，顺手核对一下上面的服务 URL。');
        }
        else if (parameter !== 'model') {
            this.render();
        }
        else {
            // Typing a model name keeps focus; only the ratio block (resolution lock and hint) is redrawn.
            const block = this.container?.querySelector('[data-aspect-block]');
            if (block) {
                block.innerHTML = aspectParameters(settings);
                this.syncImageSizeMode();
            }
        }
        void this.persist('settings');
    }
    syncConnection() {
        const saved = this.isConnectionSaved();
        const line = this.container?.querySelector('.credential-line');
        if (line)
            line.dataset.saved = String(saved);
        const url = this.container?.querySelector('[data-custom-url]');
        if (url)
            url.hidden = this.connection.channel !== 'custom';
        const name = this.container?.querySelector('[data-field="connectionName"]');
        // Never rewrite the field the player is typing in.
        if (name && name.getRootNode().activeElement !== name && name.value !== this.connectionName)
            name.value = this.connectionName;
        const select = this.container?.querySelector('[data-field="connectionProfile"]');
        if (select && this.settings) {
            const wanted = ['', ...this.settings.connectionProfiles.map(item => `${item.id}\u0000${item.name}`)].join('\u0001');
            const current = Array.from(select.options).map(option => option.value ? `${option.value}\u0000${option.textContent}` : '').join('\u0001');
            if (wanted !== current) {
                const fresh = document.createElement('option');
                fresh.value = '';
                fresh.textContent = '新配置';
                select.replaceChildren(fresh, ...this.settings.connectionProfiles.map(item => {
                    const option = document.createElement('option');
                    option.value = item.id;
                    option.textContent = item.name;
                    return option;
                }));
            }
            select.value = this.connectionId;
        }
        this.message('connection', this.connectionSaving || this.connectionTimer ? '正在存进配置…'
            : saved ? '已经自动存好了。' : this.connectionError ? `还没存下，先补齐这里：${this.connectionError}` : '填完就会自动存好。', !saved && !this.connectionTimer && !this.connectionSaving && Boolean(this.connectionError));
    }
    clearConnectionTimer() {
        if (this.connectionTimer)
            clearTimeout(this.connectionTimer);
        this.connectionTimer = 0;
    }
    scheduleConnection(delay) {
        this.clearConnectionTimer();
        this.connectionTimer = window.setTimeout(() => { this.connectionTimer = 0; void this.autoSaveConnection(); }, delay);
        this.syncConnection();
    }
    /** Leaving the page or generating must not wait for the typing pause. */
    flushConnection() {
        if (!this.connectionTimer)
            return this.connectionSaving ?? Promise.resolve();
        this.clearConnectionTimer();
        return this.autoSaveConnection();
    }
    async autoSaveConnection() {
        if (this.connectionSaving) {
            await this.connectionSaving;
            return this.isConnectionSaved() ? undefined : this.autoSaveConnection();
        }
        if (!this.settings || this.isConnectionSaved()) {
            this.connectionError = '';
            this.syncConnection();
            return;
        }
        const run = (async () => {
            try {
                this.connectionWriteFailed = false;
                this.saveConnectionDraft();
                this.connectionError = '';
            }
            catch (error) {
                this.connectionError = error.message;
                return;
            }
            try {
                await this.connectionCommit;
            }
            catch (error) {
                this.connectionWriteFailed = true;
                this.connectionError = `刚才没写进存储里（${error.message}），改一下内容或切页面时再试着存`;
            }
        })();
        this.connectionSaving = run;
        this.syncConnection();
        try {
            await run;
        }
        finally {
            this.connectionSaving = null;
            this.syncConnection();
        }
    }
    connectionCommit = Promise.resolve();
    syncParameters() {
        if (this.settings.provider !== 'novelai')
            return;
        const p = this.settings.parameters;
        const legacy = p.model === 'nai-diffusion-3';
        if (!legacy)
            p.sm = p.smDyn = false;
        if (!p.sm)
            p.smDyn = false;
        if (p.model.startsWith('nai-diffusion-5') || (!legacy && p.noiseSchedule === 'native'))
            p.noiseSchedule = 'karras';
        for (const key of ['sm', 'smDyn']) {
            const input = this.container?.querySelector(`[data-parameter="${key}"]`);
            if (input) {
                input.disabled = !legacy || (key === 'smDyn' && !p.sm);
                input.checked = p[key];
            }
        }
        const medium = isNaiMediumEffort(p.model);
        for (const key of ['steps', 'sampler', 'cfgRescale']) {
            const input = this.container?.querySelector(`[data-parameter="${key}"]`);
            if (input)
                input.disabled = medium;
        }
        const negative = this.container?.querySelector('[data-field="negative"]');
        if (negative)
            negative.disabled = medium;
        const hint = this.container?.querySelector('[data-medium-effort-hint]');
        if (hint)
            hint.hidden = !medium;
        const schedule = this.container?.querySelector('[data-parameter="noiseSchedule"]');
        if (schedule) {
            schedule.disabled = p.model.startsWith('nai-diffusion-5') || p.sampler === 'k_dpm_fast';
            schedule.value = p.noiseSchedule;
            const native = schedule.querySelector('option[value="native"]');
            if (native)
                native.disabled = !legacy;
        }
    }
    syncOpenAIComplexity() {
        if (this.settings?.provider !== 'openai' || !this.container)
            return;
        const model = this.settings.openaiParameters.model;
        const input = this.container.querySelector('[data-parameter="complexity"]');
        if (input)
            input.disabled = !supportsOpenAIImageComplexity(model);
        const hint = this.container.querySelector('[data-complexity-hint]');
        if (hint)
            hint.textContent = openAIImageComplexityHint(model);
    }
    syncSizePreset() {
        const width = this.container?.querySelector('[data-parameter="width"]');
        const height = this.container?.querySelector('[data-parameter="height"]');
        const select = this.container?.querySelector('[data-field="sizePreset"]');
        if (width && height && select) {
            const presets = this.settings.provider === 'openai' ? OPENAI_SIZE_PRESETS : NAI_SIZE_PRESETS;
            select.value = presets.find(item => item.width === width.valueAsNumber && item.height === height.valueAsNumber)?.value ?? 'custom';
        }
    }
    syncImageSizeMode() {
        if (!this.settings || !this.container)
            return;
        let mode = 'fixed', error = '';
        try {
            mode = imageSizeMode(loadModelSettings(this.settings.provider));
        }
        catch (failure) {
            error = failure.message;
        }
        for (const button of Array.from(this.container.querySelectorAll('[data-size-mode]'))) {
            button.setAttribute('aria-pressed', String(button.dataset.sizeMode === mode));
            button.disabled = this.writing || isImageSizeModeSaving() || Boolean(error);
        }
        const aspect = this.settings.provider === 'gemini' || this.settings.provider === 'grok';
        const label = this.container.querySelector('[data-size-selection-label]');
        if (label)
            label.textContent = aspect ? mode === 'ai' ? '兜底比例' : '画面比例' : mode === 'ai' ? '兜底尺寸' : '预设尺寸';
        this.message('size-mode', error || (isImageSizeModeSaving() ? '正在同步画幅模式…' : aspect ? mode === 'ai'
            ? '现在开着 AI 动态画幅：正文配图里写的 7 种画幅会自动换成对应比例（1:1 / 2:3 / 3:2 / 3:4 / 4:3 / 9:16 / 16:9），按下面选的分辨率来画；没标画幅就按兜底比例走。'
            : '现在所有图都按下面选的比例和分辨率来画。切这个模式时，会自动替你开好模型 API 预设里对应的格式条目。' : mode === 'ai'
            ? '每张图按模型给的 size 来定画幅；没写或者不在 7 种尺寸里的，就按下面兜底尺寸画。'
            : '现在所有图都用下面选好的画幅。切这个模式时，会自动替你开好模型 API 预设里对应的格式条目。'), Boolean(error));
    }
    async select(event) {
        if (this.writing)
            return;
        const field = event.target;
        if (!(field instanceof HTMLSelectElement))
            return;
        const settings = this.settings;
        if (field.dataset.field === 'sizePreset') {
            const presets = settings.provider === 'openai' ? OPENAI_SIZE_PRESETS : NAI_SIZE_PRESETS;
            const parameters = settings.provider === 'openai' ? settings.openaiParameters : settings.parameters;
            const preset = presets.find(item => item.value === field.value);
            if (preset) {
                for (const dimension of ['width', 'height']) {
                    parameters[dimension] = preset[dimension];
                    const input = this.container?.querySelector(`[data-parameter="${dimension}"]`);
                    if (input)
                        input.value = String(preset[dimension]);
                }
                void this.persist('settings');
            }
            return;
        }
        if (field.dataset.field !== 'connectionProfile' && field.dataset.field !== 'artistPreset')
            return;
        // Unsaved typing on the previous profile is kept before another one is loaded.
        if (field.dataset.field === 'connectionProfile') {
            const chosen = field.value;
            await this.flushConnection();
            field.value = chosen;
        }
        try {
            await this.write(async () => {
                if (field.dataset.field === 'connectionProfile') {
                    this.cancelModelRefresh();
                    this.clearModels();
                    const profile = settings.connectionProfiles.find(item => item.id === field.value);
                    if (profile) {
                        const connection = { channel: profile.channel, url: profile.url, key: profile.key, appendSuffix: profile.appendSuffix };
                        const next = { ...settings, connection, activeConnectionId: profile.id };
                        await saveImageSettings(next);
                        this.settings = next;
                        this.connection = { ...connection };
                    }
                    else {
                        this.connection = { channel: 'official', url: '', key: '', appendSuffix: true };
                    }
                    this.clearConnectionTimer();
                    this.connectionError = '';
                    this.connectionWriteFailed = false;
                    this.autoNamed = false;
                    this.connectionId = profile?.id ?? '';
                    this.connectionName = profile?.name ?? '';
                    this.render();
                }
                if (field.dataset.field === 'artistPreset') {
                    const preset = settings.artists.find(item => item.id === field.value);
                    const next = {
                        ...settings, activeArtistId: preset?.id ?? '',
                        positive: preset?.positive ?? settings.positive, negative: preset?.negative ?? settings.negative,
                    };
                    await saveImageSettings(next);
                    this.settings = next;
                    this.artistName = preset?.name ?? '';
                    this.render();
                }
            });
        }
        catch (error) {
            this.message(field.dataset.field === 'connectionProfile' ? 'connection' : 'artist', error.message, true);
            field.value = field.dataset.field === 'connectionProfile' ? this.connectionId : settings.activeArtistId;
        }
    }
    async click(event) {
        const target = event.target;
        if (!(target instanceof Element))
            return;
        const action = target.closest('button[data-action]')?.dataset.action;
        if (!action || this.writing)
            return;
        try {
            switch (action) {
                case 'toggle-key': {
                    const input = this.container.querySelector('[data-connection="key"]');
                    const button = target.closest('button');
                    input.type = input.type === 'password' ? 'text' : 'password';
                    button.textContent = input.type === 'password' ? '显示' : '隐藏';
                    button.setAttribute('aria-pressed', String(input.type === 'text'));
                    break;
                }
                case 'switch-provider': {
                    const provider = target.closest('button')?.dataset.provider;
                    if (provider === 'novelai' || provider === 'openai' || provider === 'gemini' || provider === 'grok')
                        await this.changeProvider(provider);
                    break;
                }
                case 'toggle-more-providers':
                    this.toggleMoreProviders();
                    break;
                case 'toggle-advanced':
                    this.toggleAdvanced();
                    break;
                case 'switch-advanced-tab': {
                    const tab = target.closest('button')?.dataset.advancedTab;
                    if (tab === 'precise' || tab === 'vibe')
                        this.switchAdvancedTab(tab);
                    break;
                }
                case 'refresh-models':
                    void this.refreshModels();
                    break;
                case 'select-size-mode': {
                    if (isImageSizeModeSaving())
                        return;
                    const mode = target.closest('button')?.dataset.sizeMode;
                    if (mode === 'fixed' || mode === 'ai') {
                        await this.write(() => saveImageSizeMode(this.settings.provider, mode));
                    }
                    break;
                }
                case 'save-artist':
                case 'update-artist':
                case 'delete-artist':
                    await this.write(() => this.saveArtist(action));
                    break;
                case 'generate':
                    void this.generate();
                    break;
                case 'cancel-generation':
                    this.request?.abort();
                    break;
            }
        }
        catch (error) {
            this.message(action === 'switch-provider' ? 'settings'
                : action === 'select-size-mode' ? 'size-mode' : 'artist', error.message, true);
        }
    }
    /**
     * Validate the draft and commit it as the active profile. The new settings take effect at once,
     * so parameter saves queued behind it keep the same connection; the write itself is awaited via connectionCommit.
     */
    saveConnectionDraft() {
        this.cancelModelRefresh();
        const settings = this.settings;
        const connection = validateConnectionFor(settings, this.connection);
        // Store the entered URL so disabling suffix completion does not keep an appended path.
        if (connection.channel === 'custom')
            connection.url = this.connection.url.trim();
        const id = this.connectionId || newId();
        const taken = (name) => settings.connectionProfiles.some(item => item.id !== id && item.name === name);
        let name = this.autoNamed || !this.connectionName.trim() ? '' : this.connectionName.trim();
        if (!name) {
            const base = connection.channel === 'official' ? OFFICIAL_NAMES[settings.provider] : new URL(connection.url).host;
            name = base;
            for (let index = 2; taken(name); index++)
                name = `${base} ${index}`;
            this.autoNamed = true;
        }
        else if (taken(name))
            throw new Error('这个配置名字已经用过了，换一个吧。');
        const profile = { ...connection, id, name };
        const next = {
            ...settings, connection, activeConnectionId: id,
            models: settings.provider === 'novelai' ? settings.models : [...this.modelOptions],
            connectionProfiles: settings.connectionProfiles.some(item => item.id === id)
                ? settings.connectionProfiles.map(item => item.id === id ? profile : item)
                : [...settings.connectionProfiles, profile],
        };
        this.settings = next;
        // Keep the trimmed key and URL as the draft; the input fields keep what was typed.
        this.connection = { ...connection };
        this.connectionName = name;
        this.connectionId = id;
        this.pendingSaves++;
        this.connectionCommit = saveImageSettings(structuredClone(next)).finally(() => { this.pendingSaves--; });
    }
    async saveArtist(action) {
        const settings = this.settings;
        const current = settings.artists.find(item => item.id === settings.activeArtistId);
        let next;
        if (action === 'delete-artist') {
            if (!current)
                throw new Error('先从下拉框里挑一个要删的配置吧。');
            next = { ...settings, artists: settings.artists.filter(item => item.id !== current.id), activeArtistId: '' };
        }
        else {
            const name = this.artistName.trim();
            if (!name)
                throw new Error('还没给这套配置起名字呢。');
            if (action === 'update-artist' && !current)
                throw new Error('先挑一套已有配置，才能点更新。');
            const id = action === 'update-artist' ? current.id : newId();
            if (settings.artists.some(item => item.id !== id && item.name === name)) {
                throw new Error('已经有一套叫这个名字的配置了；想覆盖旧的就点“更新”，不然改个名再存。');
            }
            const preset = { id, name, positive: settings.positive, negative: settings.negative };
            next = {
                ...settings, activeArtistId: id,
                artists: action === 'update-artist' ? settings.artists.map(item => item.id === id ? preset : item) : [...settings.artists, preset],
            };
        }
        await saveImageSettings(next);
        this.settings = next;
        if (action === 'delete-artist')
            this.artistName = '';
        else
            this.artistName = this.artistName.trim();
        this.render();
        this.message('artist', action === 'delete-artist' ? '这套配置已经删掉了，输入框里现写着的内容还留着。' : '画师配置存好啦。');
    }
    validParameters() {
        const fields = this.container?.querySelectorAll('[data-parameter]') ?? [];
        for (const field of Array.from(fields)) {
            if (field.checkValidity())
                continue;
            const drawer = field.closest('details');
            if (drawer)
                drawer.open = true;
            field.reportValidity();
            return false;
        }
        return true;
    }
    clearOutput() {
        if (this.imageUrl)
            URL.revokeObjectURL(this.imageUrl);
        this.imageUrl = '';
        this.imageRecord = null;
        this.generationMessage = '';
        this.generationFailed = false;
    }
    syncProviderButtons() {
        for (const button of Array.from(this.container?.querySelectorAll('[data-action="switch-provider"]') ?? [])) {
            button.disabled = this.writing || this.request !== null;
        }
    }
    mountAdvanced() {
        this.vibePanel?.destroy();
        this.vibePanel = null;
        this.precisePanel?.destroy();
        this.precisePanel = null;
        if (!this.advancedOpen || this.settings?.provider !== 'novelai')
            return;
        const model = this.settings.parameters.model;
        const tab = this.activeAdvancedTab();
        if (tab === 'precise') {
            const host = this.container?.querySelector('[data-precise-host]');
            if (host) {
                this.precisePanel = new PreciseReferencePanel();
                this.precisePanel.mount(host, model);
            }
        }
        else {
            const host = this.container?.querySelector('[data-vibe-host]');
            if (host) {
                this.vibePanel = new VibePanel();
                this.vibePanel.mount(host, model);
            }
        }
    }
    switchAdvancedTab(tab) {
        if (this.activeAdvancedTab() === tab)
            return;
        this.advancedTab = tab;
        const panel = this.container?.querySelector('#witch-advanced-panel');
        if (!panel)
            return;
        const isPrecise = tab === 'precise';
        for (const button of Array.from(panel.querySelectorAll('[data-advanced-tab]'))) {
            const active = button.dataset.advancedTab === tab;
            button.setAttribute('aria-selected', String(active));
            button.setAttribute('aria-pressed', String(active));
        }
        const title = panel.querySelector('#advanced-heading');
        if (title)
            title.textContent = isPrecise ? '精准参考' : '氛围参考';
        const desc = panel.querySelector('.section-description');
        if (desc)
            desc.textContent = isPrecise
                ? '用参考图精准锁定角色外貌、画风或服装（NAI Precise Reference，V5 支持角色 / 画风 / 服装与保持原服装）。'
                : '塞几张参考图进来，让成图的画风、色调和笔触往它那儿靠（NAI Vibe Transfer）。';
        const preciseHost = panel.querySelector('[data-precise-host]');
        const vibeHost = panel.querySelector('[data-vibe-host]');
        if (preciseHost)
            preciseHost.hidden = !isPrecise;
        if (vibeHost)
            vibeHost.hidden = isPrecise;
        this.mountAdvanced();
    }
    toggleAdvanced() {
        this.advancedOpen = !this.advancedOpen;
        const wrap = this.container?.querySelector('.advanced-features');
        const toggle = wrap?.querySelector('[data-action="toggle-advanced"]');
        const panel = wrap?.querySelector('.advanced-panel');
        if (!wrap || !toggle || !panel)
            return;
        wrap.dataset.open = String(this.advancedOpen);
        toggle.setAttribute('aria-expanded', String(this.advancedOpen));
        panel.hidden = !this.advancedOpen;
        this.mountAdvanced();
    }
    /** The paper strip stays open while Gemini or Grok is the active brush. */
    toggleMoreProviders() {
        const provider = this.settings?.provider;
        if (provider === 'gemini' || provider === 'grok')
            return;
        this.moreProviders = !this.moreProviders;
        const group = this.container?.querySelector('.image-provider-switch');
        const toggle = group?.querySelector('[data-action="toggle-more-providers"]');
        const strip = group?.querySelector('.provider-more-strip');
        if (!group || !toggle || !strip)
            return;
        group.dataset.moreOpen = String(this.moreProviders);
        toggle.setAttribute('aria-expanded', String(this.moreProviders));
        toggle.querySelector('.provider-more-label').textContent = this.moreProviders ? '收起' : '更多画笔';
        strip.hidden = !this.moreProviders;
        for (const button of Array.from(strip.querySelectorAll('button'))) {
            if (this.moreProviders)
                button.removeAttribute('tabindex');
            else
                button.tabIndex = -1;
        }
    }
    async changeProvider(provider) {
        if (!this.settings || provider === this.settings.provider || this.request || !this.validParameters())
            return;
        this.cancelModelRefresh();
        await this.flushConnection();
        await this.write(async () => {
            await saveImageSettings(structuredClone(this.settings));
            await switchImageProvider(provider);
            // Leaving Gemini / Grok for NAI or GPT folds the strip back up.
            this.moreProviders = provider === 'gemini' || provider === 'grok';
            this.clearOutput();
            this.reloadSaved();
        });
    }
    cancelModelRefresh() {
        const refreshing = this.modelRequest !== null;
        this.modelRequest?.abort();
        this.modelRequest = null;
        this.syncModelRefresh();
        if (refreshing)
            this.message('model-list', '');
    }
    clearModels() {
        if (!this.settings || this.settings.provider === 'novelai')
            return;
        this.modelOptions = [];
        this.settings.models = [];
        const list = this.container?.querySelector('#witch-image-model-options');
        if (list) {
            list.replaceChildren();
            if (this.settings.provider === 'openai')
                for (const model of OPENAI_IMAGE_26_MODELS) {
                    const option = document.createElement('option');
                    option.value = model;
                    list.append(option);
                }
        }
    }
    syncModelRefresh() {
        const button = this.container?.querySelector('[data-action="refresh-models"]');
        if (!button)
            return;
        button.disabled = this.writing || this.modelRequest !== null;
        button.textContent = this.modelRequest ? '刷新中…' : '刷新列表';
    }
    async refreshModels() {
        const settings = this.settings;
        if (!settings || settings.provider === 'novelai' || this.modelRequest)
            return;
        const request = new AbortController();
        this.modelRequest = request;
        this.syncModelRefresh();
        this.message('model-list', '正在获取模型列表…');
        const connection = { ...this.connection };
        const current = () => this.modelRequest === request && !request.signal.aborted && this.settings === settings;
        try {
            const models = settings.provider === 'gemini' ? await fetchGeminiImageModels(connection, settings.geminiParameters, request.signal)
                : settings.provider === 'grok' && settings.grokParameters.protocol === 'xai' ? await fetchGrokImageModels(connection, request.signal)
                    : await fetchOpenAIImageModels(connection, request.signal);
            if (!current())
                return;
            if (!models.length) {
                this.message('model-list', '对面没返回模型列表，旧列表还留着，也可以直接手填模型名。');
                return;
            }
            this.modelOptions = models;
            const list = this.container?.querySelector('#witch-image-model-options');
            if (list) {
                const fragment = document.createDocumentFragment();
                for (const model of new Set([...(settings.provider === 'openai' ? OPENAI_IMAGE_26_MODELS : []), ...models])) {
                    const option = document.createElement('option');
                    option.value = model;
                    fragment.append(option);
                }
                list.replaceChildren(fragment);
            }
            const savedConnection = settings.connection;
            const confirmed = connection.channel === savedConnection.channel && connection.url === savedConnection.url
                && connection.key === savedConnection.key && connection.appendSuffix === savedConnection.appendSuffix;
            if (confirmed) {
                settings.models = models;
                this.pendingSaves++;
                try {
                    await saveImageSettings(structuredClone(settings));
                }
                finally {
                    this.pendingSaves--;
                }
            }
            if (current())
                this.message('model-list', `拉到 ${models.length} 个模型，你框里填的模型名没动。${confirmed ? '' : '连接自动存好后会把这份列表一起记住。'}`);
        }
        catch (error) {
            if (current())
                this.message('model-list', error.message, true);
        }
        finally {
            if (this.modelRequest === request)
                this.modelRequest = null;
            this.syncModelRefresh();
        }
    }
    async generate() {
        if (this.request)
            return;
        if (!this.validParameters())
            return;
        this.generationFailed = false;
        await this.flushConnection();
        if (this.request)
            return;
        if (!this.isConnectionSaved()) {
            this.generationMessage = this.connectionError ? `上面的密钥配置还没弄好：${this.connectionError}` : '先把上面的密钥配置填好再试绘吧。';
            this.generationFailed = true;
            this.syncGeneration();
            emitPetEvent({ type: 'end', id: petTaskId(), task: 'image', source: 'config', result: 'failed', fault: 'setup', message: this.generationMessage });
            return;
        }
        const request = new AbortController();
        this.request = request;
        this.generationPhase = 'queued';
        this.generationMessage = '正在加入队列…';
        this.syncGeneration();
        const snapshot = structuredClone(this.settings);
        const pet = petTaskId();
        const endPet = petEnd();
        const petImage = { type: 'end', id: pet, task: 'image', source: 'config' };
        emitPetEvent({ type: 'image', id: pet, source: 'config', phase: 'start', provider: snapshot.provider });
        const source = imageChatContext();
        try {
            const result = await generateConfiguredImage(snapshot, snapshot.positive, request.signal, progress => {
                if (request.signal.aborted || this.settings?.provider !== snapshot.provider)
                    return;
                this.generationPhase = progress.state;
                this.generationMessage = progress.state === 'queued' ? `等待绘制 · 队列第 ${progress.position} 位` : '正在生成图片…';
                emitPetEvent({ type: 'image', id: pet, source: 'config', phase: progress.state,
                    position: progress.state === 'queued' ? progress.position : undefined, columns: progress.columns });
                this.syncGeneration();
            });
            if (request.signal.aborted || this.settings?.provider !== snapshot.provider) {
                endPet({ ...petImage, result: 'dropped', paid: true, message: '' });
                return;
            }
            const url = URL.createObjectURL(result.blob);
            if (this.imageUrl)
                URL.revokeObjectURL(this.imageUrl);
            this.imageUrl = url;
            this.imageFilename = `witch-paintbox-${result.seed ?? Date.now()}.${imageFileExtension(result.blob)}`;
            this.generationMessage = (result.seed === undefined ? '生成完成。' : `生成完成 · 种子 ${result.seed}`) + (result.referenceNote ? ` · ${result.referenceNote}` : '');
            endPet({ ...petImage, result: 'done', message: this.generationMessage, picture: {
                    blob: result.blob, width: result.parameters.width, height: result.parameters.height,
                    target: () => this.container?.querySelector('[data-output] img') ?? null,
                } });
            const id = newId();
            const entry = {
                ...result, id, createdAt: Date.now(), title: '绘图工坊 · 试绘', sourceName: source?.name,
                markerKey: JSON.stringify([source?.scope ?? 'unassigned', source?.chatId ?? '', 'workshop', id]),
                scenePrompt: snapshot.positive,
            };
            this.imageRecord = { id, createdAt: entry.createdAt };
            this.pendingSaves++;
            try {
                await saveImageHistory(entry);
                emitPetEvent({ type: 'history', id: pet, saved: true, message: this.generationMessage });
            }
            catch (error) {
                if (this.settings?.provider === snapshot.provider)
                    this.generationMessage = `图画好了，不过没存进回顾里：${error instanceof Error ? error.message : '存储写不进去'}`;
                emitPetEvent({ type: 'history', id: pet, saved: false, message: this.generationMessage });
            }
            finally {
                this.pendingSaves--;
            }
        }
        catch (error) {
            if (this.settings?.provider !== snapshot.provider) {
                endPet({ ...petImage, result: 'dropped', message: '' });
                return;
            }
            this.generationFailed = !request.signal.aborted;
            this.generationMessage = request.signal.aborted
                ? this.generationPhase === 'queued' ? '已经撤出排队了。' : '已经不再等结果了，不过对面的生成任务可能还在后台继续跑。'
                : error.message;
            endPet({ ...petImage, result: request.signal.aborted ? 'cancelled' : 'failed', message: this.generationMessage,
                fault: request.signal.aborted ? undefined : petFault(error), serverMayContinue: request.signal.aborted && this.generationPhase !== 'queued' });
        }
        finally {
            endPet({ ...petImage, result: 'dropped', message: '' });
            this.request = null;
            this.syncGeneration();
        }
    }
    syncGeneration() {
        if (!this.container || !this.settings)
            return;
        this.syncProviderButtons();
        const busy = this.request !== null;
        const button = this.container.querySelector('[data-action="generate"]');
        button.disabled = busy;
        button.querySelector('strong').textContent = busy ? this.generationPhase === 'queued' ? '已加入队列' : '正在生成…' : this.imageUrl ? '再次生成图片' : '点击生成图片';
        const cancel = this.container.querySelector('[data-action="cancel-generation"]');
        cancel.hidden = !busy;
        cancel.textContent = this.generationPhase === 'queued' ? '取消排队' : '取消等待';
        const message = this.container.querySelector('[data-generation-status]');
        message.textContent = this.generationMessage;
        message.classList.toggle('is-error', this.generationFailed);
        const output = this.container.querySelector('[data-output]');
        if (this.imageUrl && output.dataset.url !== this.imageUrl) {
            const image = document.createElement('img');
            image.src = this.imageUrl;
            image.alt = '本次生成的图片';
            const download = document.createElement('a');
            download.href = this.imageUrl;
            download.download = this.imageFilename;
            download.textContent = '保存图片';
            output.replaceChildren(image, download);
            output.dataset.url = this.imageUrl;
        }
        else if (!this.imageUrl && output.dataset.url) {
            output.replaceChildren();
            delete output.dataset.url;
        }
    }
}
