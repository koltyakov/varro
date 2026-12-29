import { describe, expect, it } from 'vitest';
import { svgDataUrl } from './svg-images';
import { THUMBNAIL_MAX_OUTPUT_BYTES } from './thumbnails/protocol';

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="22"><path d="M0 0h1"/></svg>';

describe('svgDataUrl', () => {
  it.each([
    ['a bare root', svg],
    ['a byte order mark', `\uFEFF${svg}`],
    [
      'an XML prolog',
      `<?xml version="1.0"?>\n<!-- a --><!-- b -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n${svg}`,
    ],
  ])('encodes SVG with %s unchanged', (_name, source) => {
    expect(svgDataUrl(Buffer.from(source))).toBe(
      `data:image/svg+xml;base64,${Buffer.from(source).toString('base64')}`
    );
  });

  it.each([
    ['empty input', ''],
    ['HTML', '<!doctype html><html></html>'],
    ['HTML containing SVG', `<html>${svg}</html>`],
    ['a missing namespace', '<svg width="22"></svg>'],
    ['an unterminated comment', `<!-- ${svg}`],
    ['custom entities', `<!DOCTYPE svg [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]>${svg}`],
  ])('rejects %s', (_name, source) => {
    expect(svgDataUrl(Buffer.from(source))).toBeNull();
  });

  it('rejects invalid UTF-8 and bounds the encoded size', () => {
    expect(svgDataUrl(Buffer.concat([Buffer.from(svg), Buffer.from([0xff])]))).toBeNull();
    const largest = Buffer.from(svg.padEnd(THUMBNAIL_MAX_OUTPUT_BYTES, ' '));
    // The webview rejects longer preview URLs.
    expect(svgDataUrl(largest)!.length).toBeLessThanOrEqual(350_000);
    expect(svgDataUrl(Buffer.concat([largest, Buffer.from(' ')]))).toBeNull();
  });
});
