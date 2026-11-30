export interface FileReference {
  path: string;
  line?: number;
  endLine?: number;
  /** Decoded Markdown heading ID, separate from the filesystem path. */
  fragment?: string;
}

export function isMarkdownHeadingTarget(path: string, fragment: string): boolean {
  return (
    /\.(?:md|markdown|mdown|mkd|mkdn|mdwn|markdn|mdtxt|mdtext)$/i.test(path) &&
    fragment.length > 0 &&
    fragment.length <= 4096 &&
    // oxlint-disable-next-line no-control-regex -- Control characters do not identify a heading.
    !/[\u0000-\u001f\u007f]/.test(fragment)
  );
}

export function fileReferenceHref({ path, line, endLine, fragment }: FileReference): string {
  if (fragment) {
    const encodedPath = encodeURI(path).replace(/#/g, '%23').replace(/\?/g, '%3F');
    return `${encodedPath}#${encodeURIComponent(fragment)}`;
  }
  return line == null ? path : `${path}:${line}${endLine == null ? '' : `-${endLine}`}`;
}
