import { openAIImageComplexityLabel, supportsOpenAIImageComplexity } from './openai-image.js';
import { normalizeCharacterCenter } from './image-prompt.js';
import { NAI_MODELS, NAI_SAMPLERS, NAI_SCHEDULES } from './novelai.js';
import { imageFileExtension } from './raster-image.js';
export function galleryPromptEditFromEntry(entry) {
    return {
        positive: entry.positive,
        negative: !entry.provider || entry.provider === 'novelai' ? entry.negative : '',
        characters: (entry.characters ?? []).map(character => ({
            positive: character.positive,
            negative: character.negative,
            ...(character.center ? { center: { x: character.center.x, y: character.center.y } } : {}),
        })),
    };
}
export function galleryPromptEquals(a, b) {
    if (a.positive !== b.positive || a.negative !== b.negative || a.characters.length !== b.characters.length)
        return false;
    return a.characters.every((character, index) => character.positive === b.characters[index].positive
        && character.negative === b.characters[index].negative
        && character.center?.x === b.characters[index].center?.x
        && character.center?.y === b.characters[index].center?.y);
}
export function hasGalleryPromptContent(edit) {
    return Boolean(edit.positive.trim() || edit.characters.some(character => character.positive.trim()));
}
/** Keep the current image, or its next surviving neighbour in the previous order. */
export function gallerySelectionAfterUpdate(previous, next, selectedId) {
    const remaining = new Set(next.map(item => item.entry.id));
    if (selectedId !== null && remaining.has(selectedId))
        return selectedId;
    const index = previous.findIndex(item => item.entry.id === selectedId);
    if (index >= 0) {
        for (let at = index + 1; at < previous.length; at++) {
            if (remaining.has(previous[at].entry.id))
                return previous[at].entry.id;
        }
        for (let at = index - 1; at >= 0; at--) {
            if (remaining.has(previous[at].entry.id))
                return previous[at].entry.id;
        }
    }
    return next.at(-1)?.entry.id ?? null;
}
export function createImageGallery(summary, signal, handlers) {
    const element = document.createElement('dialog');
    element.className = 'wp-gallery';
    element.setAttribute('aria-label', `${summary} · 图片查看器`);
    element.innerHTML = `<style>
    .wp-gallery { position: fixed; inset: 0; width: 100vw; height: 100vh; height: 100dvh; max-width: none; max-height: none; margin: 0; padding: 0; overflow: hidden; border: 0; border-radius: 0; background: #fdfaf2; color: #3c3931; font: 14px/1.5 system-ui, sans-serif; color-scheme: light; }
    .wp-gallery, .wp-gallery * { box-sizing: border-box; }
    .wp-gallery[open] { display: grid; grid-template-rows: auto auto minmax(0, 1fr); }
    .wp-gallery:not([open]), .wp-gallery [hidden] { display: none; }
    .wp-gallery::backdrop { background: #fdfaf2; }
    .wp-gallery button, .wp-gallery a { color: inherit; font: inherit; }
    .wp-gallery button, .wp-gallery-action { min-height: 38px; padding: 8px 10px; border: 0; border-radius: 0; background: transparent; box-shadow: none; text-decoration: none; cursor: pointer; white-space: nowrap; }
    .wp-gallery button:hover:not(:disabled), .wp-gallery-action:hover:not([aria-disabled="true"]) { background: #89682f12; }
    .wp-gallery button:disabled, .wp-gallery [aria-disabled="true"] { opacity: .4; cursor: default; }
    .wp-gallery :focus-visible { outline: 2px solid #89682f; outline-offset: 2px; }
    .wp-gallery-header { display: grid; min-width: 0; min-height: 0; max-height: 32vh; max-height: 32dvh; gap: 6px; padding: 10px 20px 8px; overflow-y: auto; }
    .wp-gallery-caption { display: grid; gap: 3px; min-width: 0; text-align: center; }
    .wp-gallery-caption-label { color: #756b5b; font-size: 11px; letter-spacing: .16em; }
    .wp-gallery-title { min-width: 0; margin: 0; font-size: 16px; font-weight: 550; overflow-wrap: anywhere; }
    .wp-gallery-tools { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 2px; min-width: 0; color: #675b48; font-size: 13px; }
    .wp-gallery-status { margin: 0; color: #756b5b; font-size: 12px; overflow-wrap: anywhere; }
    .wp-gallery-status:empty { display: none; }
    .wp-gallery-status[data-error="true"] { color: #a3463e; }
    .wp-gallery-history { min-width: 0; padding: 0 20px 10px; }
    .wp-gallery-counter { margin: 0 0 7px; text-align: center; font-size: 13px; color: #756b5b; font-variant-numeric: tabular-nums; }
    .wp-gallery-thumbnails { display: flex; gap: 10px; max-width: 100%; padding: 3px 2px 7px; overflow-x: auto; overscroll-behavior: contain; scrollbar-width: thin; }
    .wp-gallery-thumbnails:empty { display: none; }
    .wp-gallery .wp-gallery-thumb { flex: 0 0 64px; width: 64px; height: 64px; min-height: 0; padding: 0 0 4px; border-bottom: 2px solid transparent; opacity: .55; }
    .wp-gallery .wp-gallery-thumb[aria-current="true"] { border-bottom-color: #89682f; opacity: 1; }
    .wp-gallery .wp-gallery-thumb:hover { opacity: 1; }
    .wp-gallery-thumb img { display: block; width: 100%; height: 100%; margin: 0; object-fit: cover; }
    .wp-gallery-workspace { display: grid; grid-template-rows: minmax(0, 1fr) 0px; min-width: 0; min-height: 0; overflow: hidden; transition: grid-template-rows .18s ease; }
    .wp-gallery-workspace[data-drawer="open"] { grid-template-rows: minmax(0, 1fr) min(56%, 440px); }
    .wp-gallery-stage { position: relative; min-width: 0; min-height: 0; overflow: hidden; }
    .wp-gallery-image-frame { position: absolute; inset: 12px 20px 20px; display: grid; place-items: center; min-width: 0; min-height: 0; }
    .wp-gallery-image { position: absolute; inset: 0; display: block; width: 100%; height: 100%; min-width: 0; min-height: 0; max-width: none; max-height: none; margin: 0; object-fit: contain; }
    .wp-gallery-empty { margin: 0; color: #756b5b; }
    .wp-gallery-drawer { display: grid; grid-template-rows: auto minmax(0, 1fr); min-height: 0; overflow: hidden; border-top: 1px solid #d8cfbd; background: #f6f0e2; transform: translateY(100%); visibility: hidden; transition: transform .18s ease, visibility .18s; }
    .wp-gallery-workspace[data-drawer="open"] .wp-gallery-drawer { transform: translateY(0); visibility: visible; }
    .wp-gallery-drawer-header { display: flex; justify-content: space-between; align-items: center; gap: 16px; padding: 0 18px; }
    .wp-gallery-drawer-header h3 { margin: 0; color: #89682f; font-size: 13px; font-weight: 500; }
    .wp-gallery-drawer-body { min-height: 0; padding: 8px 20px 20px; overflow-y: auto; overscroll-behavior: contain; }
    .wp-gallery-properties { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px 22px; margin: 0; }
    .wp-gallery-properties div { min-width: 0; }
    .wp-gallery-properties dt { margin-bottom: 3px; color: #756b5b; font-size: 11px; }
    .wp-gallery-properties dd { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
    .wp-gallery-prompt-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin-top: 18px; padding-top: 14px; border-top: 1px dashed #d8cfbd; }
    .wp-gallery-prompt-hint { margin: 0; color: #756b5b; font-size: 12px; }
    .wp-gallery-prompt-hint[data-dirty="true"] { color: #89682f; font-weight: 500; }
    .wp-gallery-prompt-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .wp-gallery button.wp-gallery-btn-secondary { min-height: 32px; padding: 5px 10px; border: 1px solid #cfc4ae; border-radius: 4px; background: #fdfaf2; color: #5b5142; font-size: 12px; }
    .wp-gallery button.wp-gallery-btn-secondary:hover:not(:disabled) { background: #efe7d5; }
    .wp-gallery button.wp-gallery-btn-primary { min-height: 32px; padding: 5px 12px; border: 1px solid #89682f; border-radius: 4px; background: #89682f; color: #fffaf0; font-size: 12px; }
    .wp-gallery button.wp-gallery-btn-primary:hover:not(:disabled) { background: #745624; border-color: #745624; }
    .wp-gallery-prompt { margin-top: 14px; }
    .wp-gallery-prompt-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; margin-bottom: 6px; }
    .wp-gallery-prompt h4, .wp-gallery-prompt label { display: block; margin: 0 0 6px; font-size: 12px; font-weight: 500; color: #756b5b; }
    .wp-gallery-prompt-head label { margin: 0; }
    .wp-gallery-coord-group { display: inline-flex; align-items: center; gap: 6px; color: #756b5b; font-size: 11px; }
    .wp-gallery-coord-input { width: 58px; padding: 2px 6px; border: 1px solid #d5cab4; border-radius: 4px; background: #fdfaf2; color: #3c3931; font: 12px/1.4 system-ui, sans-serif; font-variant-numeric: tabular-nums; }
    .wp-gallery-coord-input:focus { border-color: #89682f; outline: none; box-shadow: 0 0 0 2px #89682f24; }
    .wp-gallery-prompt pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.65 system-ui, sans-serif; color: inherit; background: transparent; border: 0; padding: 0; }
    .wp-gallery-prompt-input { display: block; width: 100%; min-height: 74px; padding: 8px 10px; border: 1px solid #d5cab4; border-radius: 4px; background: #fdfaf2; color: #3c3931; font: 12px/1.6 system-ui, sans-serif; resize: vertical; }
    .wp-gallery-prompt-input:focus { border-color: #89682f; outline: none; box-shadow: 0 0 0 2px #89682f24; }
    @media (max-width: 640px) {
      .wp-gallery-header { gap: 4px; padding: 6px 12px; }
      .wp-gallery-title { font-size: 14px; }
      .wp-gallery-tools { gap: 0; font-size: 12px; }
      .wp-gallery button, .wp-gallery-action { min-height: 36px; padding: 7px 8px; }
      .wp-gallery-history { padding: 0 12px 6px; }
      .wp-gallery .wp-gallery-thumb { flex-basis: 52px; width: 52px; height: 52px; }
      .wp-gallery-image-frame { inset: 8px 12px 12px; }
      .wp-gallery-properties { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; }
      .wp-gallery-drawer-header { padding: 0 12px; }
      .wp-gallery-drawer-body { padding: 6px 12px 16px; }
    }
    @media (max-height: 500px) {
      .wp-gallery-header { gap: 2px; padding-top: 2px; padding-bottom: 4px; }
      .wp-gallery-title { font-size: 13px; }
      .wp-gallery button, .wp-gallery-action { min-height: 30px; padding-top: 4px; padding-bottom: 4px; }
      .wp-gallery-history { padding-bottom: 2px; }
      .wp-gallery-counter { margin-bottom: 2px; }
      .wp-gallery-thumbnails { padding-top: 0; padding-bottom: 3px; }
      .wp-gallery .wp-gallery-thumb { flex-basis: 36px; width: 36px; height: 36px; }
      .wp-gallery-image-frame { inset: 4px 12px 8px; }
    }
    @media (prefers-reduced-motion: reduce) { .wp-gallery-workspace, .wp-gallery-drawer { transition: none; } }
  </style>
  <header class="wp-gallery-header">
    <nav class="wp-gallery-tools" aria-label="当前图片操作">
      <button type="button" data-gallery-regenerate aria-label="再次生图" hidden disabled>再次生图</button>
      <a class="wp-gallery-action" data-gallery-download aria-label="下载当前图片" aria-disabled="true" tabindex="-1">下载</a>
      <button type="button" data-gallery-delete aria-label="删除当前图片" disabled>删除</button>
      <button type="button" data-gallery-properties aria-label="查看或修改生成属性" aria-expanded="false" disabled>生成属性</button>
      <button type="button" data-gallery-close aria-label="关闭图片查看器">关闭</button>
    </nav>
    <div class="wp-gallery-caption"><span class="wp-gallery-caption-label">画题</span><h2 class="wp-gallery-title"></h2></div>
    <p class="wp-gallery-status" role="status"></p>
  </header>
  <section class="wp-gallery-history" aria-label="同一标记的图片历史">
    <p class="wp-gallery-counter" aria-live="polite">0 / 0</p>
    <div class="wp-gallery-thumbnails" role="group" aria-label="选择历史图片"></div>
  </section>
  <div class="wp-gallery-workspace" data-drawer="closed">
    <main class="wp-gallery-stage"><div class="wp-gallery-image-frame"><img class="wp-gallery-image" decoding="async" hidden><p class="wp-gallery-empty">暂无图片</p></div></main>
    <section class="wp-gallery-drawer" aria-label="生成属性" aria-hidden="true" inert>
      <header class="wp-gallery-drawer-header"><h3>生成属性</h3><button type="button" data-gallery-drawer-close aria-label="收起生成属性">收起</button></header>
      <div class="wp-gallery-drawer-body">
        <dl class="wp-gallery-properties"></dl>
        <div data-gallery-prompts></div>
      </div>
    </section>
  </div>`;
    const title = element.querySelector('.wp-gallery-title');
    const regenerateButton = element.querySelector('[data-gallery-regenerate]');
    const download = element.querySelector('[data-gallery-download]');
    const deleteButton = element.querySelector('[data-gallery-delete]');
    const propertiesButton = element.querySelector('[data-gallery-properties]');
    const closeButton = element.querySelector('[data-gallery-close]');
    const status = element.querySelector('.wp-gallery-status');
    const counter = element.querySelector('.wp-gallery-counter');
    const thumbnails = element.querySelector('.wp-gallery-thumbnails');
    const image = element.querySelector('.wp-gallery-image');
    const empty = element.querySelector('.wp-gallery-empty');
    const workspace = element.querySelector('.wp-gallery-workspace');
    const drawer = element.querySelector('.wp-gallery-drawer');
    const drawerClose = element.querySelector('[data-gallery-drawer-close]');
    const properties = element.querySelector('.wp-gallery-properties');
    const prompts = element.querySelector('[data-gallery-prompts]');
    const thumbnailButtons = new Map();
    const canRegenerate = typeof handlers.onRegenerate === 'function';
    regenerateButton.hidden = !canRegenerate;
    let promptEditor = null;
    let items = [];
    let selectedId = null;
    let deletingId = null;
    let externalBusy = false;
    let regenerating = false;
    let drawerOpen = false;
    title.textContent = summary;
    function isBusy() {
        return externalBusy || regenerating;
    }
    function message(text = '', error = false) {
        status.textContent = text;
        status.dataset.error = String(error);
    }
    function readPromptEdit() {
        if (!promptEditor)
            return null;
        let invalidCoordIndex = -1;
        const characters = promptEditor.characterInputs.map((item, index) => {
            const xText = item.x.value.trim();
            const yText = item.y.value.trim();
            let center;
            if (xText !== '' || yText !== '') {
                if (xText === '' || yText === '') {
                    if (invalidCoordIndex < 0)
                        invalidCoordIndex = index;
                }
                else {
                    center = normalizeCharacterCenter({ x: Number(xText), y: Number(yText) });
                    if (!center && invalidCoordIndex < 0)
                        invalidCoordIndex = index;
                }
            }
            return {
                positive: item.positive.value,
                negative: item.negative.value,
                ...(center ? { center } : {}),
            };
        });
        return {
            edit: {
                positive: promptEditor.positiveInput.value,
                negative: promptEditor.negativeInput?.value ?? '',
                characters,
            },
            invalidCoordIndex,
        };
    }
    function syncActionControls() {
        const hasCurrent = items.some(item => item.entry.id === selectedId);
        const busy = isBusy();
        regenerateButton.disabled = !canRegenerate || !hasCurrent || busy || deletingId !== null;
        regenerateButton.textContent = busy ? '绘制中…' : '再次生图';
        if (promptEditor) {
            const parsed = readPromptEdit();
            const dirty = parsed.invalidCoordIndex >= 0 || !galleryPromptEquals(parsed.edit, promptEditor.original);
            promptEditor.hint.dataset.dirty = String(dirty);
            promptEditor.hint.textContent = dirty
                ? '提示词已修改，点击右侧即可按新提示词重绘（不会重复叠加画师串）。'
                : '可直接修改下方最终提示词后重绘（不会重复叠加画师串）。';
            promptEditor.resetButton.disabled = !dirty || busy || deletingId !== null;
            promptEditor.applyButton.disabled = !hasCurrent || busy || deletingId !== null;
            promptEditor.applyButton.textContent = busy ? '绘制中…' : dirty ? '按修改后的提示词重绘' : '按此提示词重绘';
        }
    }
    function buildPromptEditor(entry) {
        const original = galleryPromptEditFromEntry(entry);
        const hasNegative = !entry.provider || entry.provider === 'novelai';
        const characterPrompts = original.characters;
        if (!canRegenerate) {
            promptEditor = null;
            const promptFields = [[characterPrompts.length ? '全局正面提示词' : '正面提示词', original.positive]];
            if (hasNegative)
                promptFields.push([characterPrompts.length ? '全局负面提示词' : '负面提示词', original.negative]);
            characterPrompts.forEach((character, index) => {
                const coord = character.center ? ` · 位置 (${character.center.x}, ${character.center.y})` : '';
                promptFields.push([`角色 ${index + 1}${coord} · 正面提示词`, character.positive]);
                promptFields.push([`角色 ${index + 1} · 负面提示词`, character.negative]);
            });
            prompts.replaceChildren(...promptFields.map(([label, value]) => {
                const section = document.createElement('section');
                section.className = 'wp-gallery-prompt';
                const heading = document.createElement('h4');
                const content = document.createElement('pre');
                heading.textContent = label;
                content.textContent = value || '（空）';
                section.append(heading, content);
                return section;
            }));
            return;
        }
        const toolbar = document.createElement('div');
        toolbar.className = 'wp-gallery-prompt-toolbar';
        const hint = document.createElement('p');
        hint.className = 'wp-gallery-prompt-hint';
        const actions = document.createElement('div');
        actions.className = 'wp-gallery-prompt-actions';
        const resetButton = document.createElement('button');
        resetButton.type = 'button';
        resetButton.className = 'wp-gallery-btn-secondary';
        resetButton.dataset.galleryPromptReset = '';
        resetButton.textContent = '恢复原词';
        const applyButton = document.createElement('button');
        applyButton.type = 'button';
        applyButton.className = 'wp-gallery-btn-primary';
        applyButton.dataset.galleryPromptRegenerate = '';
        applyButton.textContent = '按此提示词重绘';
        actions.append(resetButton, applyButton);
        toolbar.append(hint, actions);
        const makeField = (labelText, value, fieldKey) => {
            const section = document.createElement('section');
            section.className = 'wp-gallery-prompt';
            const id = `wp-gallery-prompt-${fieldKey}`;
            const label = document.createElement('label');
            label.htmlFor = id;
            label.textContent = labelText;
            const textarea = document.createElement('textarea');
            textarea.id = id;
            textarea.className = 'wp-gallery-prompt-input';
            textarea.dataset.promptField = fieldKey;
            textarea.spellcheck = false;
            textarea.value = value;
            textarea.addEventListener('input', () => syncActionControls(), { signal });
            section.append(label, textarea);
            return { section, label, textarea };
        };
        const nodes = [toolbar];
        const positiveField = makeField(characterPrompts.length ? '全局正面提示词' : '正面提示词', original.positive, 'positive');
        nodes.push(positiveField.section);
        let negativeInput = null;
        if (hasNegative) {
            const negativeField = makeField(characterPrompts.length ? '全局负面提示词' : '负面提示词', original.negative, 'negative');
            negativeInput = negativeField.textarea;
            nodes.push(negativeField.section);
        }
        const characterInputs = [];
        characterPrompts.forEach((character, index) => {
            const charPos = makeField(`角色 ${index + 1} · 正面提示词`, character.positive, `char-${index}-positive`);
            const head = document.createElement('div');
            head.className = 'wp-gallery-prompt-head';
            const coordGroup = document.createElement('span');
            coordGroup.className = 'wp-gallery-coord-group';
            coordGroup.title = 'NAI 角色位置坐标（0～1，留空则由 AI 自动排布）';
            const makeCoord = (axis, value) => {
                const input = document.createElement('input');
                input.type = 'number';
                input.className = 'wp-gallery-coord-input';
                input.min = '0';
                input.max = '1';
                input.step = '0.05';
                input.inputMode = 'decimal';
                input.placeholder = axis.toUpperCase();
                input.dataset.promptField = `char-${index}-${axis}`;
                input.setAttribute('aria-label', `角色 ${index + 1} ${axis.toUpperCase()} 坐标`);
                input.value = value === undefined ? '' : String(value);
                input.addEventListener('input', () => syncActionControls(), { signal });
                return input;
            };
            const xInput = makeCoord('x', character.center?.x);
            const yInput = makeCoord('y', character.center?.y);
            coordGroup.append('位置 X', xInput, 'Y', yInput);
            head.append(charPos.label, coordGroup);
            charPos.section.prepend(head);
            const charNeg = makeField(`角色 ${index + 1} · 负面提示词`, character.negative, `char-${index}-negative`);
            characterInputs.push({ positive: charPos.textarea, negative: charNeg.textarea, x: xInput, y: yInput });
            nodes.push(charPos.section, charNeg.section);
        });
        prompts.replaceChildren(...nodes);
        promptEditor = { entryId: entry.id, original, positiveInput: positiveField.textarea, negativeInput, characterInputs, hint, resetButton, applyButton };
        resetButton.addEventListener('click', () => {
            if (!promptEditor)
                return;
            promptEditor.positiveInput.value = promptEditor.original.positive;
            if (promptEditor.negativeInput)
                promptEditor.negativeInput.value = promptEditor.original.negative;
            promptEditor.characterInputs.forEach((inputs, index) => {
                const origin = promptEditor.original.characters[index];
                inputs.positive.value = origin?.positive ?? '';
                inputs.negative.value = origin?.negative ?? '';
                inputs.x.value = origin?.center ? String(origin.center.x) : '';
                inputs.y.value = origin?.center ? String(origin.center.y) : '';
            });
            syncActionControls();
            message('已恢复为这张图原来的提示词。');
        }, { signal });
        applyButton.addEventListener('click', () => {
            const parsed = readPromptEdit();
            if (!parsed)
                return;
            if (parsed.invalidCoordIndex >= 0) {
                message(`角色 ${parsed.invalidCoordIndex + 1} 的位置坐标 X / Y 需要同时填 0 到 1 之间的数字，或同时留空。`, true);
                promptEditor?.characterInputs[parsed.invalidCoordIndex]?.x.focus();
                return;
            }
            if (!hasGalleryPromptContent(parsed.edit)) {
                message('正面提示词不能为空，至少留一点画面描述再重绘吧。', true);
                promptEditor?.positiveInput.focus();
                return;
            }
            void runRegenerate(parsed.edit);
        }, { signal });
    }
    async function runRegenerate(edit) {
        if (!handlers.onRegenerate || !selectedId || isBusy() || deletingId !== null)
            return;
        regenerating = true;
        syncActionControls();
        message(edit ? '正在按修改后的提示词加入生图队列…' : '正在加入生图队列…');
        try {
            await handlers.onRegenerate(edit);
        }
        catch (error) {
            if (!signal.aborted)
                message(error instanceof Error ? error.message : '重绘没跑通，稍后再试一次看看。', true);
        }
        finally {
            regenerating = false;
            if (!signal.aborted)
                syncActionControls();
        }
    }
    function setDrawer(open, restoreFocus = false) {
        drawerOpen = open && items.some(item => item.entry.id === selectedId);
        workspace.dataset.drawer = drawerOpen ? 'open' : 'closed';
        drawer.inert = !drawerOpen;
        drawer.setAttribute('aria-hidden', String(!drawerOpen));
        propertiesButton.setAttribute('aria-expanded', String(drawerOpen));
        if (element.open && restoreFocus)
            (drawerOpen ? drawerClose : propertiesButton).focus({ preventScroll: true });
    }
    function renderSelected() {
        const index = items.findIndex(item => item.entry.id === selectedId);
        const current = items[index];
        counter.textContent = `${current ? index + 1 : 0} / ${items.length}`;
        deleteButton.disabled = !current || deletingId !== null;
        deleteButton.textContent = deletingId ? '删除中…' : '删除';
        propertiesButton.disabled = !current;
        image.hidden = !current;
        empty.hidden = Boolean(current);
        for (const [id, button] of thumbnailButtons)
            button.setAttribute('aria-current', String(id === selectedId));
        if (!current) {
            image.removeAttribute('src');
            download.removeAttribute('href');
            download.removeAttribute('download');
            download.setAttribute('aria-disabled', 'true');
            download.tabIndex = -1;
            properties.replaceChildren();
            prompts.replaceChildren();
            promptEditor = null;
            syncActionControls();
            setDrawer(false);
            if (element.open)
                closeButton.focus({ preventScroll: true });
            return;
        }
        const { entry, url } = current;
        if (image.getAttribute('src') !== url)
            image.src = url;
        image.alt = `${summary} · 第 ${index + 1} 张`;
        image.width = entry.parameters.width;
        image.height = entry.parameters.height;
        download.href = url;
        download.download = `witch-paintbox-${entry.seed ?? entry.id}.${imageFileExtension(entry.blob)}`;
        download.removeAttribute('aria-disabled');
        download.removeAttribute('tabindex');
        const fields = [
            ['生图服务', entry.provider === 'openai' ? 'GPT / OpenAI 兼容接口' : entry.provider === 'gemini' ? 'Google Gemini'
                    : entry.provider === 'grok' ? 'xAI Grok' : 'NovelAI'],
            ['模型', entry.provider === 'openai' || entry.provider === 'gemini' || entry.provider === 'grok' ? entry.parameters.model
                    : NAI_MODELS.find(model => model.value === entry.parameters.model)?.label ?? entry.parameters.model],
            ['尺寸', `${entry.parameters.width} × ${entry.parameters.height}`],
            ['输出格式', imageFileExtension(entry.blob).toUpperCase()],
            ['生成时间', new Date(entry.createdAt).toLocaleString('zh-CN', { hour12: false })],
        ];
        if (entry.provider === 'openai') {
            fields.push(['请求质量', entry.parameters.quality]);
            if (supportsOpenAIImageComplexity(entry.parameters.model))
                fields.push(['请求规划深度', openAIImageComplexityLabel(entry.parameters.complexity)]);
        }
        else if (entry.provider === 'gemini') {
            fields.push(['接口协议', entry.parameters.protocol], ['请求比例', entry.parameters.aspectRatio], ['分辨率档位', entry.parameters.imageSize]);
        }
        else if (entry.provider === 'grok') {
            fields.push(['接口协议', entry.parameters.protocol === 'xai' ? 'xAI 原生' : 'OpenAI 兼容'], ['请求比例', entry.parameters.aspectRatio], ['分辨率档位', entry.parameters.resolution.toUpperCase()], ['请求质量', entry.parameters.quality]);
        }
        else {
            const params = entry.parameters;
            fields.push(['步数', params.steps], ['CFG', params.scale], ['采样器', NAI_SAMPLERS.find(sampler => sampler.value === params.sampler)?.label ?? params.sampler], ['噪声调度', params.model.startsWith('nai-diffusion-5') ? 'Karras' : params.sampler === 'k_dpm_fast' ? '不适用' : NAI_SCHEDULES.find(schedule => schedule.value === params.noiseSchedule)?.label ?? params.noiseSchedule], ['实际种子', entry.seed], ['引导重缩放', params.cfgRescale], ['SMEA', params.sm ? '开启' : '关闭'], ['SMEA DYN', params.smDyn ? '开启' : '关闭']);
        }
        properties.replaceChildren(...fields.map(([label, value]) => {
            const field = document.createElement('div');
            const name = document.createElement('dt');
            const detail = document.createElement('dd');
            name.textContent = String(label);
            detail.textContent = String(value);
            field.append(name, detail);
            return field;
        }));
        if (!promptEditor || promptEditor.entryId !== entry.id)
            buildPromptEditor(entry);
        syncActionControls();
    }
    function revealSelected() {
        if (selectedId && element.open)
            thumbnailButtons.get(selectedId)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    function select(id) {
        if (id === selectedId || !items.some(item => item.entry.id === id))
            return;
        selectedId = id;
        if (!deletingId)
            message();
        renderSelected();
        revealSelected();
        handlers.onSelect(id);
    }
    function setImages(nextItems, nextSelectedId) {
        const scrollLeft = thumbnails.scrollLeft;
        const focusedId = thumbnails.querySelector(':focus')?.dataset.imageId;
        const previousId = selectedId;
        const previousItems = items;
        items = [...nextItems];
        selectedId = items.some(item => item.entry.id === nextSelectedId) ? nextSelectedId
            : gallerySelectionAfterUpdate(previousItems, items, previousId);
        const liveIds = new Set(items.map(item => item.entry.id));
        for (const id of thumbnailButtons.keys())
            if (!liveIds.has(id))
                thumbnailButtons.delete(id);
        thumbnails.replaceChildren(...items.map(({ entry, url }, index) => {
            let button = thumbnailButtons.get(entry.id);
            if (!button) {
                button = document.createElement('button');
                button.type = 'button';
                button.className = 'wp-gallery-thumb';
                button.dataset.imageId = entry.id;
                const thumbnail = document.createElement('img');
                thumbnail.loading = 'lazy';
                thumbnail.decoding = 'async';
                thumbnail.alt = '';
                button.append(thumbnail);
                thumbnailButtons.set(entry.id, button);
            }
            button.setAttribute('aria-label', `查看第 ${index + 1} 张图片`);
            const thumbnail = button.firstElementChild;
            if (thumbnail.getAttribute('src') !== url)
                thumbnail.src = url;
            return button;
        }));
        renderSelected();
        if (focusedId && element.open)
            (thumbnailButtons.get(focusedId) ?? thumbnailButtons.get(selectedId ?? '') ?? closeButton).focus({ preventScroll: true });
        thumbnails.scrollLeft = scrollLeft;
        if (previousId !== selectedId)
            revealSelected();
    }
    function close() {
        setDrawer(false);
        if (element.open)
            element.close();
    }
    thumbnails.addEventListener('click', event => {
        const button = event.target.closest('[data-image-id]');
        if (button?.dataset.imageId)
            select(button.dataset.imageId);
    }, { signal });
    propertiesButton.addEventListener('click', () => setDrawer(!drawerOpen, true), { signal });
    drawerClose.addEventListener('click', () => setDrawer(false, true), { signal });
    closeButton.addEventListener('click', close, { signal });
    regenerateButton.addEventListener('click', () => { void runRegenerate(); }, { signal });
    download.addEventListener('click', event => {
        event.stopPropagation();
        if (!download.hasAttribute('href'))
            event.preventDefault();
    }, { signal });
    deleteButton.addEventListener('click', async () => {
        if (!selectedId || deletingId)
            return;
        deletingId = selectedId;
        renderSelected();
        message('正在把这张图删掉…');
        try {
            await handlers.onDelete(deletingId);
            if (!signal.aborted)
                message();
        }
        catch (error) {
            if (!signal.aborted)
                message(error instanceof Error ? error.message : '没删成，再点一次试试。', true);
        }
        finally {
            deletingId = null;
            if (!signal.aborted)
                renderSelected();
        }
    }, { signal });
    element.addEventListener('cancel', event => {
        event.preventDefault();
        if (drawerOpen)
            setDrawer(false, true);
        else
            close();
    }, { signal });
    element.addEventListener('close', () => setDrawer(false), { signal });
    element.addEventListener('click', event => event.stopPropagation(), { signal });
    element.addEventListener('keydown', event => {
        event.stopPropagation();
        const target = event.target;
        if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement || target instanceof HTMLSelectElement
            || (target instanceof HTMLElement && target.isContentEditable))
            return;
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !['ArrowLeft', 'ArrowRight'].includes(event.key))
            return;
        const index = items.findIndex(item => item.entry.id === selectedId);
        const next = items[index + (event.key === 'ArrowRight' ? 1 : -1)];
        event.preventDefault();
        if (next)
            select(next.entry.id);
    }, { signal });
    element.addEventListener('keyup', event => event.stopPropagation(), { signal });
    let portal = null;
    const removePortal = () => { portal?.remove(); portal = null; };
    signal.addEventListener('abort', () => { close(); removePortal(); }, { once: true });
    return {
        element, setImages, close,
        setSummary(value) { summary = value; title.textContent = value; element.setAttribute('aria-label', `${value} · 图片查看器`); },
        setBusy(busy, statusText, error = false) {
            externalBusy = busy;
            if (statusText !== undefined)
                message(statusText, error);
            syncActionControls();
        },
        open() {
            if (signal.aborted)
                return;
            if (element.ownerDocument !== document) {
                if (!portal || !portal.isConnected) {
                    removePortal();
                    portal = document.createElement('div');
                    portal.className = 'witch-paintbox-gallery-portal';
                    const shadow = portal.attachShadow({ mode: 'open' });
                    document.body.append(portal);
                    shadow.append(document.adoptNode(element));
                }
            }
            if (!element.isConnected)
                return;
            if (element.open && element.matches(':modal'))
                return;
            if (element.open)
                element.close();
            element.showModal();
            (thumbnailButtons.get(selectedId ?? '') ?? closeButton).focus({ preventScroll: true });
            revealSelected();
        },
    };
}
