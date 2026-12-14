// The host getter binds ownership from the plugin's module stack. Read it once,
// before callbacks run, and never resolve it through a hidden chat mirror.
const nativeEnvironment = 'Sifang' in globalThis;
export const sifangHost = globalThis.Sifang;
export function isSifangEnvironment() { return nativeEnvironment; }
/** Request the browser viewport before mounting fixed-position UI in the native room. */
export async function bindSifangWindowViewport(signal) {
    const host = sifangHost;
    if (signal.aborted || !host?.capabilities.includes('native-window-viewport') || !host.ui.windowViewport)
        return;
    const setViewport = host.ui.windowViewport.bind(host.ui);
    await setViewport(true);
    const release = () => { void setViewport(false).catch(() => { }); };
    if (signal.aborted)
        release();
    else
        signal.addEventListener('abort', release, { once: true });
}
/** Reports floating overlay bounds (desktop pet & speech bubble) directly to Sifang when supported. */
export function createSifangOverlayReporter(signal) {
    const host = sifangHost;
    if (signal.aborted || !host?.capabilities.includes('native-overlay') || typeof host.ui?.overlay !== 'function') {
        return { sync() { }, clear() { } };
    }
    const reportOverlay = host.ui.overlay.bind(host.ui);
    let lastKey = '';
    const send = (rects) => {
        const clean = [];
        for (const r of rects) {
            if (!Number.isFinite(r.left) || !Number.isFinite(r.top) || !Number.isFinite(r.width) || !Number.isFinite(r.height))
                continue;
            const left = Math.floor(r.left);
            const top = Math.floor(r.top);
            const width = Math.ceil(r.left + r.width) - left;
            const height = Math.ceil(r.top + r.height) - top;
            if (width < 2 || height < 2)
                continue;
            clean.push({ left, top, width, height });
        }
        const key = clean.map(r => `${r.left},${r.top},${r.width},${r.height}`).join('|');
        if (key === lastKey)
            return;
        lastKey = key;
        void reportOverlay(clean.length ? { rects: clean } : null).catch(() => { });
    };
    const clear = () => {
        if (!lastKey)
            return;
        lastKey = '';
        void reportOverlay(null).catch(() => { });
    };
    signal.addEventListener('abort', clear, { once: true });
    return { sync: send, clear };
}
export function requireSifangHost() {
    const host = sifangHost;
    if (!host || host.apiVersion !== 1
        || !['native-game', 'native-events', 'native-text-write', 'native-image-markers'].every(name => host.capabilities?.includes(name))
        || typeof host.game?.floor !== 'function' || typeof host.game.floors !== 'function'
        || typeof host.game.save !== 'function' || typeof host.game.replaceText !== 'function'
        || typeof host.ui?.imageMarkers !== 'function' || typeof host.ui.imageMarker !== 'function'
        || typeof host.on !== 'function') {
        throw new Error('这个独立前端的接口版本比画匣老了，需要更新到支持正文写回和原位配图的版本。');
    }
    return host;
}
