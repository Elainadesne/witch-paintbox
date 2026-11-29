import { imageSizeEntryMode } from './image-size-mode.js';
export const MAX_PRESET_GROUPS = 500;
export const MAX_PRESET_SCHEMES = 200;
export const UNGROUPED_ID = '__ungrouped';
const radioName = /二选一|三选一|四选一|五选一|六选一|单选/;
const separatorName = /^[=\-─━═]{2,}/;
export function isRadioGroup(group) {
    return typeof group.radio === 'boolean' ? group.radio : radioName.test(group.name);
}
export function isArchiveGroup(group) {
    return /^(没用的|系统占位|废弃|收纳)/.test(group.name.trim());
}
export function isSeparatorEntry(entry) {
    return entry.id.startsWith('sep-') || separatorName.test(entry.name.trim());
}
/** Entries a single-choice group or a scheme must never switch. */
export function isLockedEntry(entry) {
    return Boolean(entry.marker) || isSeparatorEntry(entry) || /锚点|前置必开|勿关/.test(entry.name) || imageSizeEntryMode(entry) !== null;
}
export function newGroupId() {
    return `grp-${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`;
}
function separatorTitle(name) {
    return name.replace(/^[=\-─━═◈◆\s]+|[=\-─━═◈◆\s]+$/g, '').trim() || '分组';
}
/** Presets without author groups fall back to their separator entries. */
export function deriveGroups(ordered) {
    const groups = [];
    let current = null;
    for (const entry of ordered) {
        if (isSeparatorEntry(entry)) {
            current = { id: `auto-${entry.id}`, name: separatorTitle(entry.name), itemIds: [entry.id] };
            groups.push(current);
        }
        else if (current)
            current.itemIds.push(entry.id);
    }
    return groups;
}
/** Visible groups in display order, plus the ids nobody claimed. */
export function effectiveGroups(groups, ordered) {
    const list = groups.length ? groups.map(group => ({ ...group, itemIds: [...group.itemIds] })) : deriveGroups(ordered);
    const claimed = new Set(list.flatMap(group => group.itemIds));
    return { groups: list, ungrouped: ordered.filter(entry => !claimed.has(entry.id)).map(entry => entry.id) };
}
/** Turn a single-choice group's other options off after one is switched on. */
export function exclusiveOff(groups, entries, id) {
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    const changed = [];
    for (const group of groups) {
        if (!isRadioGroup(group) || !group.itemIds.includes(id))
            continue;
        for (const other of group.itemIds) {
            const entry = byId.get(other);
            if (!entry || other === id || !entry.enabled || isLockedEntry(entry))
                continue;
            entry.enabled = false;
            changed.push(entry);
        }
    }
    return changed;
}
/** Listed entries follow the map; other switchable entries turn off (图灵手账 semantics). */
export function applyScheme(scheme, entries) {
    for (const entry of entries) {
        if (isLockedEntry(entry))
            continue;
        entry.enabled = Object.hasOwn(scheme.enabledMap, entry.id) ? scheme.enabledMap[entry.id] : false;
    }
}
export function schemeMatches(scheme, entries) {
    return entries.every(entry => isLockedEntry(entry)
        || entry.enabled === (Object.hasOwn(scheme.enabledMap, entry.id) ? scheme.enabledMap[entry.id] : false));
}
export function captureScheme(name, entries) {
    const enabledMap = {};
    for (const entry of entries)
        if (!isLockedEntry(entry) && entry.enabled)
            enabledMap[entry.id] = true;
    return { id: `scheme-${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}`, name, description: '', enabledMap };
}
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
/** Authors store these as objects, JSON strings or loose JS literals. */
function loose(value) {
    if (typeof value !== 'string')
        return value;
    const text = value.trim();
    if (!text)
        return null;
    try {
        return JSON.parse(text);
    }
    catch { /* try the loose form */ }
    try {
        return JSON.parse(text.replace(/([{,]\s*)([a-zA-Z_$][\w$]*)\s*:/g, '$1"$2":').replace(/,\s*([}\]])/g, '$1'));
    }
    catch {
        return null;
    }
}
function readGroups(value, known, overrides) {
    const list = loose(value);
    if (!Array.isArray(list))
        return [];
    const seen = new Set(), groups = [];
    for (const raw of list.slice(0, MAX_PRESET_GROUPS)) {
        const item = record(raw);
        if (!item || typeof item.name !== 'string' || !item.name.trim() || !Array.isArray(item.itemIds))
            continue;
        let id = typeof item.id === 'string' && item.id.trim() ? item.id.slice(0, 128) : newGroupId();
        if (seen.has(id))
            id = newGroupId();
        seen.add(id);
        const itemIds = [...new Set(item.itemIds.filter((entry) => typeof entry === 'string' && known.has(entry)))];
        const override = typeof item.radio === 'boolean' ? item.radio : overrides[id];
        groups.push({ id, name: item.name.slice(0, 128), itemIds, ...(typeof override === 'boolean' ? { radio: override } : {}) });
    }
    return groups;
}
function readSchemes(value, known) {
    const list = loose(value);
    if (!Array.isArray(list))
        return [];
    const seen = new Set(), schemes = [];
    for (const raw of list.slice(0, MAX_PRESET_SCHEMES)) {
        const item = record(raw), map = record(item?.enabledMap);
        if (!item || !map || typeof item.name !== 'string' || !item.name.trim())
            continue;
        let id = typeof item.id === 'string' && item.id.trim() ? item.id.slice(0, 128) : captureScheme('', []).id;
        if (seen.has(id))
            id = captureScheme('', []).id;
        seen.add(id);
        const enabledMap = {};
        for (const [key, flag] of Object.entries(map))
            if (known.has(key) && typeof flag === 'boolean')
                enabledMap[key] = flag;
        schemes.push({ id, name: item.name.slice(0, 128), description: typeof item.description === 'string' ? item.description.slice(0, 1024) : '', enabledMap });
    }
    return schemes;
}
function helperVariables(root) {
    const extensions = record(root.extensions) ?? root;
    const helper = extensions.tavern_helper;
    if (Array.isArray(helper)) {
        const pair = helper.find(item => Array.isArray(item) && item[0] === 'variables');
        return record(pair?.[1]) ?? {};
    }
    return record(record(helper)?.variables) ?? {};
}
/** Read the panel config 图灵的预设手账 embeds in a preset; unknown entry ids are dropped. */
export function extractPresetPanel(root, entryIds) {
    const known = new Set(entryIds);
    let groupsRaw, schemesRaw;
    const overrides = {};
    const take = (box) => {
        if (!box)
            return;
        groupsRaw ??= [box.groups, box.categories, box.turingGroups].map(loose).find(value => Array.isArray(value) && value.length);
        schemesRaw ??= [box.schemes, box.turingSchemes].map(loose).find(value => Array.isArray(value) && value.length);
        Object.assign(overrides, record(loose(box.radioOverrideMap)) ?? {});
    };
    for (const box of [root.turingConfig, root.__turing_preset_journal__, record(root.settings)?.__turing_preset_journal__])
        take(record(loose(box)));
    const vars = helperVariables(root);
    take(record(loose(vars._uni_preset_unified_v3)));
    take({ groups: vars._uni_preset_groups_v3, schemes: vars._uni_preset_schemes });
    for (const [key, value] of Object.entries(vars)) {
        if (key.startsWith('uni_preset_config_v3_'))
            take(record(loose(value)));
        else if (key.startsWith('uni_preset_groups_v3_'))
            take({ groups: value });
        else if (key.startsWith('uni_preset_schemes_'))
            take({ schemes: value });
    }
    return { groups: readGroups(groupsRaw, known, overrides), schemes: readSchemes(schemesRaw, known) };
}
function invalid() { throw new Error('预设分类或方案的格式不对，检查下填的内容。'); }
function strings(value, max) {
    if (!Array.isArray(value) || value.length > max || value.some(item => typeof item !== 'string' || item.length > 128))
        invalid();
    return [...new Set(value)];
}
export function validatePresetGroups(value, maxItems) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value) || value.length > MAX_PRESET_GROUPS)
        invalid();
    const groups = value.map(raw => {
        const item = record(raw);
        if (!item || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 128
            || typeof item.name !== 'string' || item.name.length > 128)
            invalid();
        if (item.radio !== undefined && typeof item.radio !== 'boolean')
            invalid();
        return { id: item.id, name: item.name, itemIds: strings(item.itemIds, maxItems), ...(typeof item.radio === 'boolean' ? { radio: item.radio } : {}) };
    });
    if (new Set(groups.map(group => group.id)).size !== groups.length)
        invalid();
    return groups;
}
export function validatePresetSchemes(value, maxItems) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value) || value.length > MAX_PRESET_SCHEMES)
        invalid();
    const schemes = value.map(raw => {
        const item = record(raw), map = record(item?.enabledMap);
        if (!item || !map || typeof item.id !== 'string' || !item.id.trim() || item.id.length > 128
            || typeof item.name !== 'string' || item.name.length > 128
            || typeof item.description !== 'string' || item.description.length > 1024)
            invalid();
        const entries = Object.entries(map);
        if (entries.length > maxItems || entries.some(([key, flag]) => key.length > 128 || typeof flag !== 'boolean'))
            invalid();
        return { id: item.id, name: item.name, description: item.description, enabledMap: Object.fromEntries(entries) };
    });
    if (new Set(schemes.map(scheme => scheme.id)).size !== schemes.length)
        invalid();
    return schemes;
}
