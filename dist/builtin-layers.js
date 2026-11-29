import { loadActiveAnchors } from './anchor-resolver.js';
import { formatAnchorCatalog } from './anchor-catalog.js';
import { loadSharedOutfits } from './shared-outfit-store.js';
import { registerFeatureLayer } from './feature-layers.js';
import { readWorldbook } from './worldbook-source.js';
import { isWorldbookEntryActive } from './worldbook-activation.js';
/** Only existing user-authored content is sent; neither provider adds instructions. */
export function registerBuiltinLayers() {
    const unregister = [
        registerFeatureLayer({
            id: 'worldbook', title: '世界书',
            async messages(context) {
                const messages = [];
                for (const selected of context.settings?.worldbooks ?? []) {
                    if (!selected.entries.length)
                        continue;
                    const entries = await readWorldbook(selected.name, context.signal, selected.source);
                    context.signal?.throwIfAborted();
                    if (selected.entries.some(id => !entries.some(entry => entry.id === id))) {
                        throw new Error(`“${selected.name}”里原本挂着的条目有几条被删掉了，再去重新挑一下吧。`);
                    }
                    const content = entries.filter(entry => selected.entries.includes(entry.id) && entry.enabled && entry.content.trim())
                        .filter(entry => isWorldbookEntryActive(entry, context.sourceText ?? ''))
                        .map(entry => entry.content).join('\n\n');
                    if (content)
                        messages.push({ role: 'system', content });
                }
                return messages;
            },
        }),
        registerFeatureLayer({
            id: 'anchors', title: '标签锚定',
            async messages(context) {
                const sharedOutfits = loadSharedOutfits();
                const anchors = await loadActiveAnchors();
                context.signal?.throwIfAborted();
                const content = formatAnchorCatalog(anchors, sharedOutfits);
                return content ? [{ role: 'system', content }] : [];
            },
        }),
    ];
    return () => unregister.forEach(stop => stop());
}
