import { loadAnchors } from './anchor-store.js';
import { clampFidelity, clampStrength, defaultPreferSameOutfit, deletePreciseReference, loadPreciseReferences, onPreciseReferencesChanged, preciseReferenceCaption, preciseReferenceFromImage, preciseReferenceSupport, PRECISE_REF_ANLAS, PRECISE_REF_LIMIT, PRECISE_REF_TYPES, savePreciseReference, strengthToTrack, trackToStrength, } from './precise-reference.js';
import { loadVibes, onVibesChanged } from './vibe-transfer.js';
/**
 * 高级功能 · 精准参考（NovelAI Precise Reference · V5 / V4.5）.
 * Supports Character, Style, Character & Style, and V5 Outfit references,
 * with V5 "Prefer same outfit" toggle, midpoint-1 Strength slider + negative numeric input,
 * V4.5 Fidelity slider, and 1-click import from saved character anchors/outfits.
 */
export class PreciseReferencePanel {
    items = null;
    error = '';
    notice = '';
    noticeError = false;
    host = null;
    model = '';
    urls = [];
    busy = false;
    vibeConflict = false;
    anchorPickerOpen = false;
    anchorOptions = [];
    anchorLoading = false;
    stops = [];
    constructor() {
        this.stops = [
            onPreciseReferencesChanged(() => { if (!this.busy)
                void this.reload(); }),
            onVibesChanged(() => { void this.refreshVibeConflict(); }),
        ];
    }
    mount(host, model) {
        this.host = host;
        this.model = model;
        if (this.items) {
            this.render();
            void this.refreshVibeConflict();
        }
        else
            void this.reload();
        host.addEventListener('click', event => { void this.click(event); });
        host.addEventListener('change', event => { void this.change(event); });
        host.addEventListener('input', event => this.input(event));
    }
    setModel(model) {
        if (this.model === model)
            return;
        this.model = model;
        this.render();
        void this.refreshVibeConflict();
    }
    destroy() {
        this.stops.forEach(stop => stop());
        this.stops = [];
        this.revoke();
        this.host = null;
    }
    revoke() { for (const url of this.urls)
        URL.revokeObjectURL(url); this.urls = []; }
    async refreshVibeConflict() {
        const support = preciseReferenceSupport(this.model);
        if (support.mode !== 'v4.5') {
            if (this.vibeConflict) {
                this.vibeConflict = false;
                this.render();
            }
            return;
        }
        try {
            const vibes = await loadVibes();
            const next = vibes.items.some(item => item.enabled);
            if (next !== this.vibeConflict) {
                this.vibeConflict = next;
                this.render();
            }
        }
        catch { /* Ignore vibe read error here. */ }
    }
    async reload() {
        try {
            this.items = await loadPreciseReferences();
            this.error = '';
        }
        catch (error) {
            this.error = error.message;
        }
        await this.refreshVibeConflict();
        this.render();
    }
    say(text, error = false) {
        this.notice = text;
        this.noticeError = error;
        const node = this.host?.querySelector('[data-precise-status]');
        if (node) {
            node.textContent = text;
            node.classList.toggle('is-error', error);
        }
    }
    render() {
        const host = this.host;
        if (!host)
            return;
        this.revoke();
        host.replaceChildren();
        if (this.error) {
            const message = document.createElement('p');
            message.className = 'config-status is-error';
            message.textContent = this.error;
            host.append(message);
            return;
        }
        const items = this.items;
        if (!items) {
            const p = document.createElement('p');
            p.className = 'config-status';
            p.textContent = '正在翻出之前存的精准参考…';
            host.append(p);
            return;
        }
        const support = preciseReferenceSupport(this.model);
        const active = items.filter(item => item.enabled && preciseReferenceCaption(item, support) !== null);
        const skippedOutfits = items.filter(item => item.enabled && item.type === 'costume' && !support.outfitReferences).length;
        const charRefs = active.filter(item => item.type === 'character' || item.type === 'character&style').length;
        const intro = document.createElement('p');
        intro.className = 'config-status vibe-intro';
        if (!support.supported) {
            intro.textContent = '精准参考只支持 NAI V5 和 V4.5 模型；当前模型画图时会先跳过这里的参考图。';
            intro.classList.add('is-warning');
        }
        else if (support.mode === 'v5') {
            intro.textContent = 'NAI V5 精准参考支持角色、画风、角色与画风、服装四种类型。强度条中间刻度就是 1（最高可拉到 5），右侧数字框也支持直接填负值用来反向排斥；人物参考可单独开关“保持原服装”。';
        }
        else {
            intro.textContent = 'NAI V4.5 精准参考支持角色、画风与角色与画风，可同时调参考强度和忠实度（服装参考为 V5 专属，在 V4.5 下会自动跳过）。';
        }
        const warnings = [];
        if (support.mode === 'v4.5' && this.vibeConflict && active.length) {
            const warn = document.createElement('p');
            warn.className = 'config-status is-error';
            warn.textContent = '注意：NAI 官方规定精准参考与氛围参考不能同时启用。当前是 V4.5 且氛围参考也勾着图，开画前请先关掉其中一边。';
            warnings.push(warn);
        }
        if (support.supported && charRefs > 1) {
            const blend = document.createElement('p');
            blend.className = 'config-status vibe-intro is-warning';
            blend.textContent = `当前同时启用了 ${charRefs} 张角色类参考图：按官方说明，多张角色参考目前会混合到同一个角色身上，不会自动拆成不同人物。`;
            warnings.push(blend);
        }
        const list = document.createElement('ul');
        list.className = 'vibe-list precise-list';
        list.toggleAttribute('data-disabled', !support.supported);
        for (const item of items)
            list.append(this.row(item, support));
        if (!items.length) {
            const empty = document.createElement('li');
            empty.className = 'vibe-empty';
            empty.textContent = '还没有精准参考图。上传角色立绘、画风例图或想穿的服装图，或者直接从已存的角色锚定里挑一张。';
            list.append(empty);
        }
        const actions = document.createElement('div');
        actions.className = 'vibe-actions';
        const full = items.length >= PRECISE_REF_LIMIT;
        actions.innerHTML = `
      <label class="text-button vibe-upload${full ? ' is-disabled' : ''}">添加参考图<input type="file" data-precise-add accept="image/png,image/jpeg,image/webp" multiple hidden${full ? ' disabled' : ''}></label>
      <button type="button" class="text-button" data-precise-action="toggle-anchors"${full ? ' disabled' : ''}>${this.anchorPickerOpen ? '收起角色锚定图' : '从角色锚定选取'}</button>`;
        const nodes = [intro, ...warnings, list, actions];
        if (this.anchorPickerOpen)
            nodes.push(this.anchorPickerView(full));
        const summary = document.createElement('p');
        summary.className = 'config-status vibe-summary';
        const cost = active.length * PRECISE_REF_ANLAS;
        summary.textContent = support.supported
            ? `已启用 ${active.length} / ${PRECISE_REF_LIMIT} 张生效参考。${cost ? `每生成 1 张图将额外消耗 ${cost} Anlas（每张参考 +${PRECISE_REF_ANLAS} Anlas）。` : `开启后每张参考图每画 1 张额外消耗 ${PRECISE_REF_ANLAS} Anlas。`}${skippedOutfits ? ` 另有 ${skippedOutfits} 张服装参考因 V4.5 不支持将被跳过。` : ''}`
            : `库里存着 ${items.length} / ${PRECISE_REF_LIMIT} 张精准参考图，切到 V5 或 V4.5 后立刻生效。`;
        if (cost)
            summary.classList.add('is-warning');
        const status = document.createElement('p');
        status.className = 'config-status';
        status.dataset.preciseStatus = '';
        status.setAttribute('role', 'status');
        status.textContent = this.notice;
        status.classList.toggle('is-error', this.noticeError);
        nodes.push(summary, status);
        host.append(...nodes);
    }
    anchorPickerView(full) {
        const box = document.createElement('div');
        box.className = 'precise-anchor-picker';
        if (this.anchorLoading) {
            box.innerHTML = '<p class="config-status">正在读取角色锚定里的参考图…</p>';
            return box;
        }
        if (!this.anchorOptions.length) {
            box.innerHTML = '<p class="config-status">角色锚定和衣柜里还没上传过图片；先去“插件功能 → 标签锚定”给角色或服装配张图吧。</p>';
            return box;
        }
        const hint = document.createElement('p');
        hint.className = 'config-status';
        hint.textContent = '点一下就能复制进精准参考列表（角色立绘默认设为“角色参考”，服装图默认设为“服装参考”）：';
        const grid = document.createElement('div');
        grid.className = 'precise-anchor-grid';
        for (const option of this.anchorOptions) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'precise-anchor-card';
            btn.dataset.preciseAction = 'pick-anchor';
            btn.dataset.anchorKey = option.key;
            btn.disabled = full;
            const url = URL.createObjectURL(option.blob);
            this.urls.push(url);
            const img = document.createElement('img');
            img.src = url;
            img.alt = '';
            img.loading = 'lazy';
            const meta = document.createElement('span');
            meta.innerHTML = `<strong>${escapeHtml(option.label)}</strong><small>${escapeHtml(option.sublabel)}</small>`;
            btn.append(img, meta);
            grid.append(btn);
        }
        box.append(hint, grid);
        return box;
    }
    row(item, support) {
        const row = document.createElement('li');
        row.className = 'vibe-item precise-item';
        row.dataset.preciseId = item.id;
        const unsupportedOutfit = item.type === 'costume' && !support.outfitReferences;
        row.classList.toggle('is-off', !item.enabled || unsupportedOutfit);
        const thumb = document.createElement('div');
        thumb.className = 'vibe-thumb';
        const url = URL.createObjectURL(item.image);
        this.urls.push(url);
        const image = document.createElement('img');
        image.src = url;
        image.alt = '';
        image.loading = 'lazy';
        thumb.append(image);
        const body = document.createElement('div');
        body.className = 'vibe-body';
        const head = document.createElement('div');
        head.className = 'vibe-head';
        const toggle = document.createElement('label');
        toggle.className = 'vibe-toggle';
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.checked = item.enabled;
        check.dataset.preciseField = 'enabled';
        check.setAttribute('aria-label', `启用 ${item.name}`);
        toggle.append(check);
        const name = document.createElement('input');
        name.type = 'text';
        name.value = item.name;
        name.maxLength = 120;
        name.dataset.preciseField = 'name';
        name.setAttribute('aria-label', '参考图名称');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'vibe-remove';
        remove.dataset.preciseAction = 'delete';
        remove.setAttribute('aria-label', `移除 ${item.name}`);
        remove.textContent = '×';
        head.append(toggle, name, remove);
        const modeRow = document.createElement('div');
        modeRow.className = 'precise-mode-row';
        const typeWrap = document.createElement('label');
        typeWrap.className = 'precise-type-field';
        const typeLabel = document.createElement('span');
        typeLabel.textContent = '参考类型';
        const select = document.createElement('select');
        select.dataset.preciseField = 'type';
        for (const option of PRECISE_REF_TYPES) {
            const opt = document.createElement('option');
            opt.value = option.value;
            opt.textContent = option.label;
            if (option.value === item.type)
                opt.selected = true;
            select.append(opt);
        }
        typeWrap.append(typeLabel, select);
        modeRow.append(typeWrap);
        if (support.outfitReferences && (item.type === 'character' || item.type === 'character&style')) {
            const outfitToggle = document.createElement('label');
            outfitToggle.className = 'precise-outfit-toggle';
            outfitToggle.title = 'Prefer same outfit：开启后尽量保持参考图角色的原始服装；关闭则更自由换装或配合服装参考使用。';
            const outfitCheck = document.createElement('input');
            outfitCheck.type = 'checkbox';
            outfitCheck.checked = item.preferSameOutfit;
            outfitCheck.dataset.preciseField = 'preferSameOutfit';
            outfitToggle.append(outfitCheck, document.createTextNode('保持原服装'));
            modeRow.append(outfitToggle);
        }
        const strengthMax = support.strengthMax;
        const strengthValue = clampStrength(item.strength, strengthMax);
        const strengthRow = document.createElement('div');
        strengthRow.className = 'precise-slider-row';
        strengthRow.title = strengthMax > 1
            ? 'V5 强度范围 0～5，滑条正中对应 1；右侧数字框也可直接填负值。'
            : 'V4.5 强度范围 0～1；右侧数字框也可直接填负值。';
        const strengthLabel = document.createElement('span');
        strengthLabel.textContent = '参考强度';
        const strengthRange = document.createElement('input');
        strengthRange.type = 'range';
        strengthRange.min = '0';
        strengthRange.max = '100';
        strengthRange.step = '1';
        strengthRange.value = String(strengthToTrack(strengthValue, strengthMax));
        strengthRange.dataset.preciseSlider = 'strength';
        strengthRange.setAttribute('aria-label', '参考强度滑条');
        const strengthNum = document.createElement('input');
        strengthNum.type = 'number';
        strengthNum.min = String(-strengthMax);
        strengthNum.max = String(strengthMax);
        strengthNum.step = '0.05';
        strengthNum.value = String(strengthValue);
        strengthNum.dataset.preciseField = 'strength';
        strengthNum.setAttribute('aria-label', '参考强度数值（支持负值）');
        strengthRow.append(strengthLabel, strengthRange, strengthNum);
        body.append(head, modeRow, strengthRow);
        if (support.fidelity) {
            const fidelityRow = document.createElement('div');
            fidelityRow.className = 'precise-slider-row';
            fidelityRow.title = 'Fidelity（仅 V4.5）：1 更严格锁死参考细节，0 给提示词更大改写自由。';
            const fidelityLabel = document.createElement('span');
            fidelityLabel.textContent = '忠实度';
            const fidelityRange = document.createElement('input');
            fidelityRange.type = 'range';
            fidelityRange.min = '0';
            fidelityRange.max = '1';
            fidelityRange.step = '0.05';
            fidelityRange.value = String(item.fidelity);
            fidelityRange.dataset.preciseSlider = 'fidelity';
            fidelityRange.setAttribute('aria-label', '忠实度滑条');
            const fidelityNum = document.createElement('input');
            fidelityNum.type = 'number';
            fidelityNum.min = '0';
            fidelityNum.max = '1';
            fidelityNum.step = '0.05';
            fidelityNum.value = String(item.fidelity);
            fidelityNum.dataset.preciseField = 'fidelity';
            fidelityNum.setAttribute('aria-label', '忠实度数值');
            fidelityRow.append(fidelityLabel, fidelityRange, fidelityNum);
            body.append(fidelityRow);
        }
        const tags = document.createElement('p');
        tags.className = 'vibe-tags';
        const caption = preciseReferenceCaption(item, support);
        tags.textContent = unsupportedOutfit
            ? '服装参考仅 V5 支持，当前 V4.5 会跳过此项'
            : [
                caption ? `协议标记：${caption}` : '',
                item.strength < 0 ? '负强度反向排斥' : '',
                `+${PRECISE_REF_ANLAS} Anlas`,
            ].filter(Boolean).join(' · ');
        body.append(tags);
        row.append(thumb, body);
        return row;
    }
    find(target) {
        const id = target?.closest('[data-precise-id]')?.dataset.preciseId;
        return this.items?.find(item => item.id === id);
    }
    async commit(item, redraw = true) {
        this.busy = true;
        try {
            await savePreciseReference(item);
            this.say('精准参考已自动存好。');
        }
        catch (error) {
            this.say(error.message, true);
        }
        finally {
            this.busy = false;
        }
        if (redraw)
            this.render();
    }
    input(event) {
        const field = event.target;
        if (!(field instanceof HTMLInputElement))
            return;
        const row = field.closest('[data-precise-id]');
        if (!row)
            return;
        const support = preciseReferenceSupport(this.model);
        if (field.dataset.preciseSlider === 'strength') {
            const num = row.querySelector('[data-precise-field="strength"]');
            if (num)
                num.value = String(trackToStrength(Number(field.value), support.strengthMax));
        }
        else if (field.dataset.preciseSlider === 'fidelity') {
            const num = row.querySelector('[data-precise-field="fidelity"]');
            if (num)
                num.value = Number(field.value).toFixed(2).replace(/\.?0+$/, '') || '0';
        }
        else if (field.dataset.preciseField === 'strength') {
            const slider = row.querySelector('[data-precise-slider="strength"]');
            const value = Number(field.value);
            if (slider && Number.isFinite(value))
                slider.value = String(strengthToTrack(value, support.strengthMax));
        }
        else if (field.dataset.preciseField === 'fidelity') {
            const slider = row.querySelector('[data-precise-slider="fidelity"]');
            const value = Number(field.value);
            if (slider && Number.isFinite(value))
                slider.value = String(clampFidelity(value));
        }
    }
    async change(event) {
        const field = event.target;
        if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement) || !this.items)
            return;
        if (field instanceof HTMLInputElement && field.hasAttribute('data-precise-add')) {
            await this.addFiles(field);
            return;
        }
        const item = this.find(field);
        if (!item)
            return;
        const support = preciseReferenceSupport(this.model);
        if (field instanceof HTMLInputElement && field.dataset.preciseSlider) {
            if (field.dataset.preciseSlider === 'strength')
                item.strength = trackToStrength(Number(field.value), support.strengthMax);
            else if (field.dataset.preciseSlider === 'fidelity')
                item.fidelity = clampFidelity(Number(field.value));
            await this.commit(item, true);
            return;
        }
        const key = field.dataset.preciseField;
        if (!key)
            return;
        if (key === 'enabled' && field instanceof HTMLInputElement)
            item.enabled = field.checked;
        else if (key === 'name' && field instanceof HTMLInputElement)
            item.name = field.value.trim().slice(0, 120) || item.name;
        else if (key === 'type' && field instanceof HTMLSelectElement) {
            const next = field.value;
            if (next !== item.type) {
                item.type = next;
                // Official NAI default: ON for Character & Style, OFF for Character.
                item.preferSameOutfit = defaultPreferSameOutfit(next);
            }
        }
        else if (key === 'preferSameOutfit' && field instanceof HTMLInputElement) {
            item.preferSameOutfit = field.checked;
        }
        else if (key === 'strength' && field instanceof HTMLInputElement) {
            item.strength = clampStrength(Number(field.value), support.strengthMax);
        }
        else if (key === 'fidelity' && field instanceof HTMLInputElement) {
            item.fidelity = clampFidelity(Number(field.value));
        }
        await this.commit(item, key !== 'name');
    }
    async addFiles(field) {
        const files = Array.from(field.files ?? []);
        field.value = '';
        if (!files.length || !this.items)
            return;
        const room = PRECISE_REF_LIMIT - this.items.length;
        const added = [];
        try {
            for (const file of files.slice(0, room))
                added.push(await preciseReferenceFromImage(file, file.name, 'character'));
            this.busy = true;
            for (const item of added)
                await savePreciseReference(item);
            this.busy = false;
            await this.reload();
            this.say(`加进来 ${added.length} 张精准参考图。${files.length > added.length ? `最多装 ${PRECISE_REF_LIMIT} 张，多余的没塞进去。` : ''}`);
        }
        catch (error) {
            this.busy = false;
            this.say(error.message, true);
        }
    }
    async loadAnchorOptions() {
        this.anchorLoading = true;
        this.render();
        try {
            const anchors = await loadAnchors();
            const list = [];
            for (const anchor of anchors) {
                if (anchor.portrait) {
                    list.push({ key: `portrait:${anchor.id}`, label: anchor.name, sublabel: '角色立绘 → 角色参考', type: 'character', blob: anchor.portrait });
                }
                for (const outfit of anchor.outfits) {
                    if (outfit.image) {
                        list.push({ key: `outfit:${anchor.id}:${outfit.id}`, label: `${anchor.name} · ${outfit.name}`, sublabel: '服装图 → 服装参考', type: 'costume', blob: outfit.image });
                    }
                }
            }
            this.anchorOptions = list;
        }
        catch (error) {
            this.anchorOptions = [];
            this.say(error.message, true);
        }
        finally {
            this.anchorLoading = false;
            this.render();
        }
    }
    async click(event) {
        const button = event.target?.closest('button[data-precise-action]');
        if (!button || !this.items)
            return;
        const action = button.dataset.preciseAction;
        if (action === 'delete') {
            const item = this.find(button);
            if (!item)
                return;
            this.busy = true;
            try {
                await deletePreciseReference(item.id);
            }
            catch (error) {
                this.say(error.message, true);
            }
            finally {
                this.busy = false;
            }
            await this.reload();
            this.say(`已经把“${item.name}”拿掉了。`);
            return;
        }
        if (action === 'toggle-anchors') {
            this.anchorPickerOpen = !this.anchorPickerOpen;
            if (this.anchorPickerOpen)
                void this.loadAnchorOptions();
            else
                this.render();
            return;
        }
        if (action === 'pick-anchor') {
            if (this.items.length >= PRECISE_REF_LIMIT) {
                this.say(`最多装 ${PRECISE_REF_LIMIT} 张精准参考图。`, true);
                return;
            }
            const chosen = this.anchorOptions.find(opt => opt.key === button.dataset.anchorKey);
            if (!chosen)
                return;
            try {
                const created = await preciseReferenceFromImage(chosen.blob, chosen.label, chosen.type);
                this.busy = true;
                await savePreciseReference(created);
                this.busy = false;
                await this.reload();
                this.say(`已把“${chosen.label}”加入精准参考。`);
            }
            catch (error) {
                this.busy = false;
                this.say(error.message, true);
            }
        }
    }
}
function escapeHtml(value) {
    return value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}
