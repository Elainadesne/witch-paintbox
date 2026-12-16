import { loadActiveAnchors, resolveAnchorPromptFields } from './anchor-resolver.js';
import { loadSharedOutfits } from './shared-outfit-store.js';
const GRID_AXIS = {
    A: 0.1, B: 0.3, C: 0.5, D: 0.7, E: 0.9,
    '1': 0.1, '2': 0.3, '3': 0.5, '4': 0.7, '5': 0.9,
};
function roundCoord(value) {
    return Math.round(value * 100) / 100;
}
export function normalizeCharacterCenter(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const { x, y } = value;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y))
        return undefined;
    if (x < 0 || x > 1 || y < 0 || y > 1)
        return undefined;
    return { x: roundCoord(x), y: roundCoord(y) };
}
/**
 * Parse an optional leading position prefix on a character column:
 * - Normalized coordinates: `@(0.25, 0.75)` (0..1 range, matching NAI V5 free coordinates)
 * - Classic 5x5 grid cell: `@(A1)` .. `@(E5)`
 */
export function extractCharacterCenter(source) {
    const trimmed = source.trimStart();
    const numeric = /^@\(\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*[,，]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*\)\s*(?:[,，]\s*)?/.exec(trimmed);
    if (numeric) {
        const center = normalizeCharacterCenter({ x: Number(numeric[1]), y: Number(numeric[2]) });
        if (center)
            return { center, rest: trimmed.slice(numeric[0].length).trim() };
    }
    const grid = /^@\(\s*([A-Ea-e])\s*([1-5])\s*\)\s*(?:[,，]\s*)?/.exec(trimmed);
    if (grid) {
        return {
            center: { x: GRID_AXIS[grid[1].toUpperCase()], y: GRID_AXIS[grid[2]] },
            rest: trimmed.slice(grid[0].length).trim(),
        };
    }
    return { rest: source.trim() };
}
const TEXT_BLOCK_PATTERN = /(?:^|\r\n|\r|\n)[ \t]*Text[ \t]*:/i;
/** Place artist tags before any trailing NAI `Text:` block so text rendering is never corrupted. */
export function appendArtistToPrompt(prompt, artist) {
    const cleanArtist = artist.trim();
    if (!cleanArtist)
        return prompt;
    if (!prompt.trim())
        return cleanArtist;
    const match = TEXT_BLOCK_PATTERN.exec(prompt);
    if (!match)
        return [prompt, cleanArtist].filter(value => value.trim()).join(', ');
    const lineBreak = match[0].startsWith('\r\n') ? '\r\n'
        : match[0].startsWith('\r') ? '\r'
            : '\n';
    const before = prompt.slice(0, match.index).trimEnd();
    const textBlock = prompt.slice(match.index).replace(/^(?:\r\n|\r|\n)+/, '');
    const head = [before, cleanArtist].filter(Boolean).join(', ');
    return `${head}${lineBreak}${textBlock}`;
}
const COMIC_HINT_PATTERN = /\b(?:comic|4koma|2koma|3koma|manga|webtoon|manhwa|manhua|comic\s+page|manga\s+page|speech\s+bubble|speech\s+bubbles|thought\s+bubble|comic\s+panels?|manga\s+panels?|multiple\s+panels?|split\s+panels?)\b|(?:漫画|マンガ|分镜|コマ割|[0-9０-９]コマ|吹き出し|セリフ)/i;
/** Detect prompts explicitly asking for manga/comic pages or rendered in-image text. */
export function isComicOrTextPrompt(scene) {
    return COMIC_HINT_PATTERN.test(scene) || TEXT_BLOCK_PATTERN.test(scene);
}
const COMIC_CONFLICTING_NEGATIVES = new Set([
    'multiple views',
    'comic',
    '4koma',
    '2koma',
    '3koma',
    'manga',
    'speech bubble',
    'speech bubbles',
    'thought bubble',
    'dialogue',
    'text',
    'english text',
    'japanese text',
    'chinese text',
    'words',
    'letters',
    'sound effects',
    'captions',
    'no text',
    'negative space',
    'blank page',
    'halftone',
    'screentone',
    'split screen',
    'panel',
    'panels',
    'manga panel',
    'comic panel',
    'bordered',
    'letterboxed',
]);
function splitTopLevelTags(text) {
    const parts = [];
    let start = 0;
    let weighted = false;
    const brackets = [];
    const pairs = { '{': '}', '[': ']', '(': ')', '<': '>' };
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\\') {
            i++;
            continue;
        }
        if (text.slice(i, i + 2) === '::') {
            if (weighted) {
                weighted = false;
                i++;
                continue;
            }
            if (/(?:^|[\s,，([{])[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text.slice(0, i))) {
                weighted = true;
                i++;
                continue;
            }
        }
        if (!weighted) {
            if (pairs[ch])
                brackets.push(pairs[ch]);
            else if (')]}>'.includes(ch) && brackets.at(-1) === ch)
                brackets.pop();
        }
        if (!weighted && !brackets.length && (ch === ',' || ch === '，')) {
            parts.push(text.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(text.slice(start));
    return parts;
}
function normalizeTagKey(tag) {
    let inner = tag.trim();
    const weightMatch = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)::([\s\S]*?)::$/.exec(inner);
    if (weightMatch)
        inner = weightMatch[1].trim();
    while ((inner.startsWith('{') && inner.endsWith('}'))
        || (inner.startsWith('[') && inner.endsWith(']'))
        || (inner.startsWith('(') && inner.endsWith(')'))) {
        inner = inner.slice(1, -1).trim();
    }
    return inner.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
}
function stripNegativeSegment(part) {
    const trimmed = part.trim();
    if (!trimmed)
        return '';
    if (COMIC_CONFLICTING_NEGATIVES.has(normalizeTagKey(trimmed)))
        return '';
    const weighted = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)::)(.+?)(::)$/.exec(trimmed);
    if (weighted) {
        const inner = stripComicConflictingNegative(weighted[2]);
        return inner ? `${weighted[1]}${inner}${weighted[3]}` : '';
    }
    const wrap = /^(\{)([\s\S]*)(\})$|^(\[)([\s\S]*)(\])$|^(\()([\s\S]*)(\))$/.exec(trimmed);
    if (wrap) {
        const open = wrap[1] ?? wrap[4] ?? wrap[7];
        const body = wrap[2] ?? wrap[5] ?? wrap[8];
        const close = wrap[3] ?? wrap[6] ?? wrap[9];
        if (body.includes(',') || body.includes('，')) {
            const inner = stripComicConflictingNegative(body);
            return inner ? `${open}${inner}${close}` : '';
        }
    }
    return trimmed;
}
/** Remove global negative tags that directly suppress comic panels, speech bubbles, screentone, or text. */
export function stripComicConflictingNegative(negative) {
    if (!negative.trim())
        return negative;
    const kept = splitTopLevelTags(negative)
        .map(stripNegativeSegment)
        .filter(Boolean);
    return kept.join(', ');
}
function formatWeight(value) {
    return String(Math.round(value * 100) / 100);
}
/** Scale artist tags using NAI `w::...::` syntax without creating invalid nested `::` groups. */
export function scaleArtistForComic(artistPositive, weight) {
    const trimmed = artistPositive.trim();
    if (!trimmed)
        return '';
    if (!Number.isFinite(weight) || weight >= 1)
        return artistPositive;
    if (weight <= 0)
        return '';
    const factor = Math.max(0, Math.min(1, weight));
    if (!trimmed.includes('::'))
        return `${formatWeight(factor)}::${trimmed}::`;
    const parts = splitTopLevelTags(trimmed).map(part => part.trim()).filter(Boolean);
    const output = [];
    const plain = [];
    const flushPlain = () => {
        if (!plain.length)
            return;
        output.push(`${formatWeight(factor)}::${plain.join(', ')}::`);
        plain.length = 0;
    };
    for (const part of parts) {
        const weighted = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))::([\s\S]*?)::$/.exec(part);
        if (weighted) {
            flushPlain();
            const scaled = Number(weighted[1]) * factor;
            if (Math.abs(scaled) >= 0.01)
                output.push(`${formatWeight(scaled)}::${weighted[2]}::`);
        }
        else if (part.includes('::')) {
            // Preserve malformed/unusual :: tokens untouched rather than nesting ::.
            flushPlain();
            output.push(part);
        }
        else {
            plain.push(part);
        }
    }
    flushPlain();
    return output.join(', ');
}
/** Delimiters belong to the source protocol, never to tags expanded from storage or dialogue quotes. */
function separators(source) {
    const found = [];
    const brackets = [];
    const pairs = { '{': '}', '[': ']', '(': ')', '<': '>' };
    const quotePairs = { '「': '」', '『': '』', '“': '”' };
    let weighted = false;
    let invalid = false;
    let hasOperator = false;
    let inTextBlock = false;
    for (let index = 0; index < source.length; index++) {
        const character = source[index];
        if (character === '\\') {
            index++;
            continue;
        }
        // Protect NAI `Text:` block content from treating dialogue `~` as negative separators.
        if ((index === 0 || source[index - 1] === '\n' || source[index - 1] === '\r') && !weighted && !brackets.length) {
            if (/^[ \t]*Text[ \t]*:/i.test(source.slice(index)))
                inTextBlock = true;
        }
        if (!weighted && quotePairs[character]) {
            const targetClose = quotePairs[character];
            let close = -1;
            for (let scan = index + 1; scan < source.length; scan++) {
                if (source[scan] === '\n' || source[scan] === '\r')
                    break;
                if (source[scan] === targetClose) {
                    close = scan;
                    break;
                }
            }
            if (close !== -1) {
                index = close;
                continue;
            }
        }
        if (!weighted && character === '"') {
            let close = -1;
            for (let scan = index + 1; scan < source.length; scan++) {
                if (source[scan] === '\\') {
                    scan++;
                    continue;
                }
                if (source[scan] === '\n' || source[scan] === '\r')
                    break;
                if (source[scan] === '"') {
                    close = scan;
                    break;
                }
            }
            if (close !== -1) {
                index = close;
                continue;
            }
        }
        if (source.slice(index, index + 2) === '::') {
            // A closing :: belongs to the current numeric emphasis group. Plain
            // colons in copyright names and other tags never start such a group.
            if (weighted) {
                weighted = false;
                index++;
                continue;
            }
            if (/(?:^|[\s,，|~([{])[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(source.slice(0, index))) {
                weighted = true;
                index++;
                continue;
            }
        }
        if (character === '|') {
            hasOperator = true;
            if (!weighted && !brackets.length) {
                found.push({ index, value: '|' });
                inTextBlock = false;
            }
        }
        else if (character === '~' && !inTextBlock) {
            hasOperator = true;
            if (!weighted && !brackets.length)
                found.push({ index, value: '~' });
        }
        if (weighted)
            continue;
        if (pairs[character])
            brackets.push(pairs[character]);
        else if (')]}>'.includes(character) && brackets.pop() !== character)
            invalid = true;
    }
    // Ambiguous delimiters mean ordinary text, not a failed generation.
    if (hasOperator && (invalid || weighted || brackets.length))
        return null;
    return found;
}
function parseScene(source, characterLimit) {
    const plain = { positive: source, characters: [] };
    if (!characterLimit)
        return plain;
    const operators = separators(source);
    if (!operators)
        return plain;
    const bars = operators.filter(item => item.value === '|');
    const tildes = operators.filter(item => item.value === '~');
    if (!bars.length || bars.length > characterLimit)
        return plain;
    const positive = source.slice(0, bars[0].index).trim();
    if (!positive || tildes.some(item => item.index < bars[0].index))
        return plain;
    const characters = [];
    for (const [index, bar] of bars.entries()) {
        const end = bars[index + 1]?.index ?? source.length;
        const negatives = tildes.filter(item => item.index > bar.index && item.index < end);
        if (negatives.length > 1)
            return plain;
        const rawPositive = source.slice(bar.index + 1, negatives[0]?.index ?? end).trim();
        const { center, rest } = extractCharacterCenter(rawPositive);
        const negative = negatives.length ? source.slice(negatives[0].index + 1, end).trim() : '';
        if (!rest)
            return plain;
        characters.push({ positive: rest, negative, ...(center ? { center } : {}) });
    }
    return { positive, characters };
}
/** Recognize optional columns, then expand positive fields from one library snapshot. */
export async function prepareImagePrompt(scene, globalNegative, artistPositive = '', characterLimit = 22, comicOptions = {}) {
    const parsed = parseScene(scene, characterLimit);
    const comicScene = isComicOrTextPrompt(scene);
    const effectiveArtist = comicScene && comicOptions.artistWeight !== undefined
        ? scaleArtistForComic(artistPositive, comicOptions.artistWeight)
        : artistPositive;
    const effectiveGlobalNegative = comicScene && comicOptions.stripConflictingNegative
        ? stripComicConflictingNegative(globalNegative)
        : globalNegative;
    const positives = [parsed.positive, ...parsed.characters.map(character => character.positive)];
    const anchors = positives.some(prompt => /[\p{Script=Han}@]/u.test(prompt)) ? await loadActiveAnchors() : [];
    const outfits = positives.some(prompt => prompt.includes('#')) ? loadSharedOutfits() : [];
    const expand = (positive) => resolveAnchorPromptFields(positive, anchors, outfits);
    const expanded = expand(parsed.positive);
    const mergeNegative = (original, anchored) => anchored
        ? [original, anchored].filter(text => text.trim()).join(', ') : original;
    return {
        // Artist tags are not protocol input and are placed before any trailing NAI Text: block.
        positive: appendArtistToPrompt(expanded.positive, effectiveArtist),
        negative: mergeNegative(effectiveGlobalNegative, expanded.negative),
        characters: parsed.characters.map(character => {
            const expandedChar = expand(character.positive);
            return {
                positive: expandedChar.positive,
                negative: mergeNegative(character.negative, expandedChar.negative),
                ...(character.center ? { center: { ...character.center } } : {}),
            };
        }),
    };
}
