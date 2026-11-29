import type { ImageProvider } from './image-settings.js';
import type { AnchorReference } from './anchor-resolver.js';
import { withFault } from './pet-events.js';

/** A picture ready to send: re-encoded, bounded in size, labelled with who it shows. */
export interface PreparedReference {
  label: string;
  blob: Blob;
  mimeType: string;
  base64: string;
}

const LONG_EDGE = 1024;

/**
 * Reference pictures one request may carry. Gemini numbers follow Google's per-model character
 * limits; Grok's comes from xAI's image editing docs. GPT is a conservative cap of our own.
 */
export function referenceImageLimit(provider: ImageProvider, model: string): number {
  const name = model.trim().replace(/^models\//, '');
  if (provider === 'gemini') {
    if (/^gemini-3-pro-image/.test(name)) return 5;
    if (/^(?:gemini-nano-banana-2|gemini-3\.1-flash-image)/.test(name)) return 4;
    return 3;
  }
  if (provider === 'grok') return 5;
  if (provider === 'openai') return 8;
  return 0;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 32_768) binary += String.fromCharCode(...bytes.subarray(start, start + 32_768));
  return btoa(binary);
}

/** Shrink to a 1024 long edge and flatten to JPEG; the stored original is never touched. */
async function shrink(blob: Blob): Promise<Blob> {
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(blob); }
  catch { throw withFault(new Error('有一张角色参考图读不出来，回角色页重新传一张吧。'), 'reference'); }
  try {
    const scale = Math.min(1, LONG_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale)), height = Math.max(1, Math.round(bitmap.height * scale));
    if (scale === 1 && blob.type === 'image/jpeg') return blob;
    const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
    const context = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!context) return blob;
    // Transparent areas would turn black in JPEG.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    if (canvas instanceof HTMLCanvasElement) {
      return await new Promise<Blob>(resolve => canvas.toBlob(result => resolve(result ?? blob), 'image/jpeg', 0.9));
    }
    return await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
  } finally { bitmap.close(); }
}

export async function prepareReferences(references: readonly AnchorReference[], signal: AbortSignal): Promise<PreparedReference[]> {
  const prepared: PreparedReference[] = [];
  for (const reference of references) {
    signal.throwIfAborted();
    const blob = await shrink(reference.blob);
    const mimeType = blob.type || 'image/jpeg';
    prepared.push({ label: reference.label, blob, mimeType, base64: bytesToBase64(new Uint8Array(await blob.arrayBuffer())) });
  }
  return prepared;
}

/** Short status line telling the player which pictures went along and which did not fit. */
export function referenceNote(sent: readonly { label: string }[], skipped: readonly string[]): string {
  const parts: string[] = [];
  if (sent.length) parts.push(`带了 ${sent.length} 张角色参考图（${sent.map(item => item.label).join('、')}）`);
  if (skipped.length) parts.push(`${skipped.join('、')} 超出这个模型能收的张数，没带图`);
  return parts.join('；');
}
