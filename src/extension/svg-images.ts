import { THUMBNAIL_MAX_OUTPUT_BYTES } from './thumbnails/protocol';

/**
 * Encode a bounded, standalone SVG for an `<img>` source. Browsers disable scripts, interaction and
 * external resources there, so never insert this markup into a document. The bundled codec has no
 * SVG decoder, so the original vector is passed through instead of a thumbnail.
 */
export function svgDataUrl(bytes: Uint8Array): string | null {
  if (!bytes.byteLength || bytes.byteLength > THUMBNAIL_MAX_OUTPUT_BYTES) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trimStart();
  } catch {
    return null;
  }
  // Skip the prolog. A DOCTYPE with an internal subset leaves its declarations behind and is
  // rejected below, which also excludes custom entity expansion.
  for (;;) {
    const end = text.startsWith('<?')
      ? '?>'
      : text.startsWith('<!--')
        ? '-->'
        : /^<!doctype\s/i.test(text)
          ? '>'
          : null;
    if (!end) break;
    const index = text.indexOf(end);
    if (index === -1) return null;
    text = text.slice(index + end.length).trimStart();
  }
  // Images require the namespace, unlike SVG embedded in HTML.
  if (!/^<svg\s[^>]*\bxmlns\s*=\s*["']http:\/\/www\.w3\.org\/2000\/svg["']/.test(text)) return null;
  return `data:image/svg+xml;base64,${Buffer.from(bytes).toString('base64')}`;
}
