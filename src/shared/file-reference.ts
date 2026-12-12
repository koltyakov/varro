export interface FileReference {
  path: string;
  line?: number;
  endLine?: number;
  /** Decoded Markdown heading or HTML fragment, separate from the filesystem path. */
  fragment?: string;
}

export function fileFragmentKind(path: string, fragment: string): 'markdown' | 'html' | null {
  // oxlint-disable-next-line no-control-regex -- Reject control characters in decoded fragments.
  if (!fragment || fragment.length > 4096 || /[\u0000-\u001f\u007f]/.test(fragment)) return null;
  if (/\.html?$/i.test(path)) return 'html';
  if (/\.(?:md|markdown|mdown|mkd|mkdn|mdwn|markdn|mdtxt|mdtext)$/i.test(path)) return 'markdown';
  return null;
}

export function fileReferenceHref({ path, line, endLine, fragment }: FileReference): string {
  if (fragment) {
    const encodedPath = encodeURI(path).replace(/#/g, '%23').replace(/\?/g, '%3F');
    return `${encodedPath}#${encodeURIComponent(fragment)}`;
  }
  return line == null ? path : `${path}:${line}${endLine == null ? '' : `-${endLine}`}`;
}
