import { anchorsForScope, loadAnchors, type CharacterAnchor } from './anchor-store.js';
import { anchorScopes } from './chat-host.js';
import { loadSharedOutfits, type SharedOutfit } from './shared-outfit-store.js';
import { withFault } from './pet-events.js';

const alternateClothing = new Set(['nude', 'completely nude', 'topless', 'bikini', 'swimsuit', 'nightgown', 'towel']);

/** One picture attached for a natural-language provider, in first-mention order. */
export interface AnchorReference {
  label: string;
  blob: Blob;
}

export interface ResolvedAnchorPrompt {
  positive: string;
  negative: string;
  references: AnchorReference[];
  /** Characters that had a picture but did not fit under the model's limit. */
  skipped: string[];
}

export interface AnchorResolveOptions {
  /** How many reference pictures may be attached; 0 keeps the text-only behaviour (NAI). */
  pictures?: number;
}

/** Only this card's characters plus the global ones; nothing outside a chat but the global ones. */
export async function loadActiveAnchors(): Promise<CharacterAnchor[]> {
  return anchorsForScope(await loadAnchors(), anchorScopes());
}

export async function resolveStoredAnchorPrompt(prompt: string): Promise<string> {
  return (await resolveStoredAnchorPromptFields(prompt)).positive;
}

export async function resolveStoredAnchorPromptFields(prompt: string, options: AnchorResolveOptions = {}): Promise<ResolvedAnchorPrompt> {
  if (!/[\p{Script=Han}@#]/u.test(prompt)) return { positive: prompt, negative: '', references: [], skipped: [] };
  const anchors = /[\p{Script=Han}@]/u.test(prompt) ? await loadActiveAnchors() : [];
  const outfits = prompt.includes('#') ? loadSharedOutfits() : [];
  return resolveAnchorPromptFields(prompt, anchors, outfits, options);
}

interface Wrapper { prefix: string; body: string; suffix: string; active: boolean }

// Only reference names decode protocol escapes; stored tag strings and all
// other NAI escapes must survive expansion unchanged.
function referenceName(value: string): string {
  return value.replace(/\\([|~])/g, '$1');
}

/** Unwrap whole emphasis groups only; copyright parentheses and LoRA tags stay intact. */
function wrapper(token: string): Wrapper | null {
  const numeric = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))::([\s\S]*)::$/.exec(token);
  if (numeric) return { prefix: `${numeric[1]}::`, body: numeric[2], suffix: '::', active: Number(numeric[1]) > 0 };
  const pairs: Record<string, string> = { '{': '}', '[': ']', '(': ')', '<': '>' };
  const close = pairs[token[0]];
  if (!close || token[0] === '<' || !token.endsWith(close)) return null;
  const stack: string[] = [];
  let weighted = false;
  for (let i = 0; i < token.length; i++) {
    const character = token[i];
    if (character === '\\') { i++; continue; }
    if (token.slice(i, i + 2) === '::') { weighted = !weighted; i++; continue; }
    if (weighted) continue;
    if (pairs[character]) stack.push(pairs[character]);
    else if (')]}>'.includes(character)) {
      if (stack.pop() !== character || (!stack.length && i !== token.length - 1)) return null;
    }
  }
  if (stack.length || weighted) return null;
  const body = token.slice(1, -1);
  const weight = token[0] === '(' ? /:([+-]?(?:\d+(?:\.\d*)?|\.\d+))$/.exec(body) : null;
  return { prefix: token[0], body: weight ? body.slice(0, weight.index) : body,
    suffix: (weight?.[0] ?? '') + close, active: !weight || Number(weight[1]) > 0 };
}

/** Visit independent tags, preserving separators, whitespace, and original weight syntax. */
function mapTags(source: string, visit: (token: string, nested: boolean, active: boolean) => string,
  depth = 0, active = true): string {
  if (depth > 64) throw withFault(new Error('这串 tag 的权重括号套了太多层，精简一下再试。'), 'reference');
  function part(value: string): string {
    const token = value.trim();
    if (!token) return value;
    const group = wrapper(token);
    const mapped = group
      ? group.prefix + mapTags(group.body, visit, depth + 1, active && group.active) + group.suffix
      : visit(token, depth > 0, active);
    return value.slice(0, value.length - value.trimStart().length) + mapped + value.slice(value.trimEnd().length);
  }
  const closing: string[] = [];
  let weighted = false, start = 0, result = '';
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (character === '\\') { index++; continue; }
    if (source.slice(index, index + 2) === '::') { weighted = !weighted; index++; continue; }
    if (weighted) continue;
    const bracket = '([{<'.indexOf(character);
    if (bracket >= 0) closing.push(')]}>'[bracket]);
    else if (character === closing.at(-1)) closing.pop();
    else if (!closing.length && /[,，|~\r\n]/.test(character)) {
      result += part(source.slice(start, index)) + character;
      start = index + 1;
    }
  }
  return result + part(source.slice(start));
}

/** Expand saved content once. Unknown @names pass through as plain text; unknown #outfits still fail. */
export function resolveAnchorPrompt(prompt: string, anchors: readonly CharacterAnchor[], sharedOutfits: readonly SharedOutfit[] = []): string {
  return resolveAnchorPromptFields(prompt, anchors, sharedOutfits).positive;
}

/** Resolve each source field independently so a character's negatives stay in its own column. */
export function resolveAnchorPromptFields(prompt: string, anchors: readonly CharacterAnchor[], sharedOutfits: readonly SharedOutfit[] = [],
  options: AnchorResolveOptions = {}): ResolvedAnchorPrompt {
  const names = new Map<string, CharacterAnchor>();
  // In a group chat two member cards may reuse a name; the first loaded one keeps it.
  for (const anchor of anchors) for (const name of [anchor.name, ...anchor.aliases]) if (!names.has(name)) names.set(name, anchor);
  const pictureLimit = Math.max(0, Math.floor(options.pictures ?? 0));
  const attached = new Map<string, AnchorReference>();
  const skipped = new Set<string>();
  const orderedNames = [...names.keys()].sort((a, b) => b.length - a.length);
  const shared = new Map(sharedOutfits.map(outfit => [outfit.name, outfit]));
  let omitDefault = false;
  mapTags(prompt, (token, _nested, active) => {
    if (active && (alternateClothing.has(token.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' '))
      || (token.startsWith('#') && shared.has(referenceName(token.slice(1).trim()))))) omitDefault = true;
    return token;
  });

  function reference(token: string, prefixed: boolean): { anchor: CharacterAnchor; outfit: string | null } | null {
    const body = referenceName(prefixed ? token.slice(1).trim() : token);
    // Longest known name wins, including old names that contain a single colon.
    const name = orderedNames.find(name => {
      if (body === name) return true;
      if (!body.startsWith(name)) return false;
      const suffix = body.slice(name.length).trimStart();
      return suffix.startsWith('/') || (prefixed && suffix.startsWith(':'));
    });
    if (!name) return null;
    return { anchor: names.get(name)!, outfit: body === name ? null : body.slice(name.length).trimStart().slice(1).trim() };
  }

  const negativeAnchors = new Set<string>();
  const negatives: string[] = [];
  const positive = mapTags(prompt, (token, nested, active) => {
    if (token.startsWith('#')) {
      const outfit = shared.get(referenceName(token.slice(1).trim()));
      if (outfit) return outfit.tags;
      // A pre-existing literal name beginning with # keeps its legacy meaning.
      if (nested || !reference(token, false)) throw withFault(new Error(`找不到通用服装“${token.slice(1).trim() || '（空）'}”，看看是不是名字写错了。`), 'reference');
    }
    const prefixed = token.startsWith('@');
    const match = prefixed ? reference(token, true) ?? (!nested ? reference(token, false) : null)
      : !nested ? reference(token, false) : null;
    if (!match) {
      // Unsaved characters (e.g. canon anime names) pass through without the @ marker instead of failing the draw.
      return prefixed ? token.slice(1).trim() : token;
    }
    const { anchor, outfit: outfitName } = match;
    let outfit;
    if (outfitName !== null) {
      if (outfitName !== '无服装') {
        outfit = anchor.outfits.find(item => item.name === outfitName);
        if (!outfit && prefixed && outfitName === 'default') outfit = anchor.outfits.find(item => item.id === anchor.selectedOutfitId);
        else if (!outfit && !(prefixed && outfitName === 'base')) {
          throw withFault(new Error(`“${anchor.name}”的衣柜里没有叫“${outfitName || '（空）'}”的衣服，核对一下名字。`), 'reference');
        }
      }
    } else if (!prefixed || !omitDefault) {
      outfit = anchor.outfits.find(item => item.id === anchor.selectedOutfitId);
      if (anchor.selectedOutfitId && !outfit) throw withFault(new Error(`“${anchor.name}”原本设好的默认衣服找不到了，回锚定页重选一下。`), 'reference');
    }
    if (active && !negativeAnchors.has(anchor.id) && anchor.negative?.trim()) {
      negativeAnchors.add(anchor.id);
      negatives.push(anchor.negative);
    }
    // An outfit's own picture shows that look; otherwise the character picture stands in.
    const outfitPicture = outfit?.image ?? null;
    const picture = outfitPicture ?? anchor.portrait;
    if (pictureLimit && active && picture) {
      const key = `${anchor.id}/${outfitPicture ? outfit!.id : ''}`;
      const label = outfitPicture ? `${anchor.name}（${outfit!.name}）` : anchor.name;
      if (!attached.has(key) && attached.size < pictureLimit) attached.set(key, { label, blob: picture });
      if (!attached.has(key)) skipped.add(label);
      else if (anchor.referenceMode === 'image') {
        // The picture replaces the text it covers; the name stays so the model can tie it to the picture.
        return outfitPicture ? anchor.name : [anchor.name, outfit?.tags].filter(Boolean).join(', ');
      }
    }
    return [anchor.appearance, outfit?.tags].filter(Boolean).join(', ');
  });
  // Stored negative tags are opaque text, never another round of @/# or |/~ parsing.
  return { positive, negative: negatives.join(', '), references: [...attached.values()], skipped: [...skipped] };
}
