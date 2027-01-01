import {
  createEffect,
  For,
  Show,
  createSignal,
  createMemo,
  onSettled,
  onCleanup,
  untrack,
} from 'solid-js';
import { type JSX, Portal } from '@solidjs/web';

import DOMPurify from 'dompurify';
import { renderToString as renderKatex } from 'katex';
import { marked, Tokenizer } from 'marked';
import type { Token, Tokens } from 'marked';
import type { Mermaid, MermaidConfig } from 'mermaid';
import { writeClipboard } from '../lib/write-clipboard';
import { openPathWithResult, postMessage } from '../lib/bridge';
import { logWarn } from '../lib/log';
import { highlightCode, resolveCodeLanguage } from '../lib/code-highlighter';
import { CodeHighlightBinding } from '../lib/code-highlight-binding';
import {
  getCachedValue,
  setCachedValue,
  resetMarkdownCaches,
  markdownCacheStats,
} from '../lib/markdown-cache';
import type { MarkdownStringCache } from '../lib/markdown-cache';
import { state, theme } from '../lib/state';
import { isMissedTranscriptPending } from '../lib/message-list-layout';
import { getLeafPathName, normalizePath } from '../lib/path-display';
import { formatCommandDisplay } from '../lib/command-display';
import { getSessionReferenceContextKey, splitSessionReferenceText } from '../lib/session-reference';
import {
  getSessionReferenceLookupScope,
  lookupSessionReferences,
} from '../lib/session-reference-lookups';
import { client } from '../lib/client';
import { rememberDirectSessionReturn } from '../lib/session-navigation';
import { selectSession } from '../hooks/useOpenCode';
import { modalFocus } from '../lib/modal-focus';
import { mixRgb, parseThemeColor } from '../lib/theme';
import { getExternalLinkContext, isSafeExternalHref } from '../lib/external-link';
import { parseRemoteImageUrl } from '../../shared/remote-images';
import { parseLocalImagePath } from '../../shared/local-images';
import { getLinkContext, getQuoteContext } from '../lib/link-context';
import { asRecord, getString } from '../lib/runtime-values';
import { parseCitationSymbol } from '../../shared/citation-symbol';
import { fileFragmentKind, fileReferenceHref } from '../../shared/file-reference';
import type { FileReference } from '../../shared/file-reference';
import { checkIcon, copyIcon, expandIcon, xmarkIcon } from '../lib/ui-icons';
import { createExternalLinkIconElement } from './ExternalLinkIcon';
import { createFileTypeIconElement, hasRecognizedFileType } from './FileTypeIcon';
import { createMaterialChipIconElement } from './MaterialChipIcon';
import { createUiIconElement, UiIcon } from './UiIcon';
import { Tooltip } from './Tooltip';
import { RemoteMarkdownImage } from './RemoteMarkdownImage';
import { LocalMarkdownImage } from './LocalMarkdownImage';
import { MarkdownCitationLinks } from './markdown-citation-links';
import { markdownCitationSelection } from './markdown-citation-selection';
import { isPathLabelTruncated, middleTruncatePathLabel } from './markdown-path-truncation';
import { showSessionActionFeedback } from './chat/SessionActionFeedback';

interface MarkdownProps {
  content: string;
  sessionID?: string;
  directory?: string;
  cacheByContent?: boolean;
  forceStreaming?: boolean;
  lightweight?: boolean;
  class?: string;
  inlineSlots?: MarkdownInlineSlot[];
  disablePathLinkify?: boolean;
  escapeHtml?: boolean;
}

export type MarkdownInlineSlot = {
  marker: string;
  render: () => JSX.Element;
};

type ParseMarkdownOptions = {
  cacheByContent: boolean;
  directory?: string;
  disablePathLinkify?: boolean;
  disableCodeHighlighting?: boolean;
  allowMermaidHydration?: boolean;
  escapeHtml?: boolean;
};

type StreamingMarkdownSegments = {
  stableContent: string;
  tailContent: string;
};

type MarkdownFenceState = {
  char: string;
  length: number;
};

type StreamingMarkdownScanState = {
  content: string;
  lastBoundary: number | null;
  safeBoundary: number;
  openFence: MarkdownFenceState | null;
  openMath: boolean;
  resumeIndex: number;
  resumeLastBoundary: number | null;
  resumeOpenFence: MarkdownFenceState | null;
  resumeOpenMath: boolean;
};

type MarkdownRenderSegments = StreamingMarkdownSegments & {
  scanState: StreamingMarkdownScanState | null;
  hasUnclosedFence: boolean;
};

type IncompleteStreamingMarkdown = {
  content: string;
  marker: string | null;
  pendingText: string | null;
  hidePendingText: boolean;
  showIndicator?: boolean;
  pendingBullet?: boolean;
};

type MarkdownHydrationFlags = {
  copyButtons: boolean;
  mermaid: boolean;
  remoteImages: boolean;
  localImages: boolean;
};

type RenderMarkdownContext = {
  unfinishedLine: boolean;
  directory: string;
  disablePathLinkify: boolean;
  disableCodeHighlighting: boolean;
  disableCache: boolean;
  allowMermaidHydration: boolean;
  escapeHtml: boolean;
};

const renderer = new marked.Renderer();
class MarkdownTokenizer extends Tokenizer {
  override code() {
    return undefined;
  }

  override emStrong(src: string, maskedSrc: string, prevChar?: string) {
    // Marked masks closing delimiters, but still checks the unmasked opening delimiter.
    if ((src[0] === '*' || src[0] === '_') && maskedSrc[maskedSrc.length - src.length] !== src[0]) {
      return undefined;
    }
    return super.emStrong(src, maskedSrc, prevChar);
  }
}
const tokenizer = new MarkdownTokenizer();
let renderMarkdownContext: RenderMarkdownContext | null = null;
const SHELL_LANGS = new Set(['', 'bash', 'console', 'shell', 'sh', 'zsh']);
const ALLOWED_HTML_TAGS = [
  'a',
  'blockquote',
  'br',
  'button',
  'code',
  'del',
  'div',
  'em',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'line',
  'ol',
  'p',
  'path',
  'polyline',
  'pre',
  'span',
  'strong',
  'svg',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'ul',
];
const ALLOWED_HTML_ATTRIBUTES = [
  'aria-hidden',
  'aria-label',
  'alt',
  'class',
  'data-copy',
  'data-copy-text',
  'data-external',
  'data-file',
  'data-inferred-code-path',
  'data-citation-symbol',
  'data-lang',
  'data-highlight-lang',
  'data-mermaid-source',
  'data-remote-image',
  'data-local-image',
  'data-varro-generated',
  'd',
  'fill',
  'height',
  'hidden',
  'href',
  'points',
  'role',
  'start',
  'stroke',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-width',
  'title',
  'type',
  'viewBox',
  'width',
  'x1',
  'x2',
  'y1',
  'y2',
];
const KATEX_HTML_TAGS = [
  'annotation',
  'annotation-xml',
  'math',
  'menclose',
  'merror',
  'mfrac',
  'mi',
  'mmultiscripts',
  'mn',
  'mo',
  'mover',
  'mpadded',
  'mphantom',
  'mprescripts',
  'mrow',
  'mroot',
  'ms',
  'mspace',
  'msqrt',
  'mstyle',
  'msub',
  'msubsup',
  'msup',
  'mtable',
  'mtd',
  'mtext',
  'mtr',
  'munder',
  'munderover',
  'none',
  'semantics',
];
const KATEX_HTML_ATTRIBUTES = [
  'accent',
  'accentunder',
  'align',
  'bevelled',
  'columnlines',
  'columnalign',
  'columnspacing',
  'columnspan',
  'display',
  'displaystyle',
  'encoding',
  'equalcolumns',
  'equalrows',
  'frame',
  'framespacing',
  'linethickness',
  'lspace',
  'mathvariant',
  'maxsize',
  'minsize',
  'movablelimits',
  'notation',
  'preserveAspectRatio',
  'rowalign',
  'rowlines',
  'rowspacing',
  'rowspan',
  'rspace',
  'scriptlevel',
  'separator',
  'stretchy',
  'symmetric',
  'voffset',
  'xmlns',
];
const KATEX_RENDER_OPTIONS = {
  throwOnError: false,
  strict: 'ignore',
  trust: false,
  output: 'htmlAndMathml',
} as const;
// Models also put the formula on the same lines as its display delimiters.
const DISPLAY_MATH_BLOCK_RE = /^\$\$((?:\\[\s\S]|[^\\])+?)\$\$(?=\n|$)/;
// CJK prose does not require spaces around formulas. Keep ASCII word boundaries strict.
const CJK_MATH_BOUNDARY = String.raw`\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}，。！？：；、（）［］｛｝【】《》〈〉「」『』〔〕`;
const INLINE_MATH_OPEN_BOUNDARY_RE = new RegExp(String.raw`[\s([{${CJK_MATH_BOUNDARY}]$`, 'u');
const INLINE_MATH_RE = new RegExp(
  String.raw`^(\${1,2})(?!\$)((?:\\.|[^\\\n$])+)\1(?=[\s?!.,:;)\]}${CJK_MATH_BOUNDARY}]|$)`,
  'u'
);
const MAX_COPY_TEXT_LENGTH = 20_000;
const MAX_MERMAID_SOURCE_LENGTH = 100_000;
const MERMAID_SVG_CACHE_LIMIT = 20;
const TRUSTED_RENDERER_ATTRIBUTE = 'data-varro-generated';
const PRIVATE_RENDERER_ATTRIBUTES = [
  'data-remote-image',
  'data-local-image',
  'data-copy',
  'data-copy-text',
  'data-external',
  'data-file',
  'data-inferred-code-path',
  'data-citation-symbol',
  'data-lang',
  'data-highlight-lang',
  'data-mermaid-source',
];
const codeBlockHtmlCache: MarkdownStringCache = new Map();
const renderedMarkdownCache: MarkdownStringCache = new Map();
const sanitizeHtmlCache: MarkdownStringCache = new Map();
interface CodeBlockHtmlParams {
  text: string;
  lang?: string;
  headerLabel?: string;
  headerDetail?: string;
  className?: string;
  copyText?: string;
  showCopyButton?: boolean;
  disableHighlighting?: boolean;
  disableCache?: boolean;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getRenderedMarkdownCacheKey(content: string, options: ParseMarkdownOptions) {
  return JSON.stringify([
    state.editorContext.workspacePath || '',
    options.directory || '',
    getSessionReferenceContextKey(content),
    options.disablePathLinkify ? 'no-paths' : 'paths',
    options.disableCodeHighlighting ? 'plain-code' : 'highlight-code',
    options.allowMermaidHydration ? 'hydrate-mermaid' : 'defer-mermaid',
    options.escapeHtml ? 'escaped-html' : 'rendered-html',
    content,
  ]);
}

export function renderHighlightedCodeHtml(
  text: string,
  lang?: string,
  disableCache = false
): string {
  const resolvedLanguage = resolveCodeLanguage(lang);
  return (
    (!disableCache && resolvedLanguage && highlightCode(text, resolvedLanguage)) || escapeHtml(text)
  );
}

export function renderCodeBlockHtml(params: CodeBlockHtmlParams): string {
  const lang = params.lang?.trim() || undefined;
  const className = params.className?.trim();
  const copyText = params.copyText ?? params.text;
  const showCopyButton = params.showCopyButton !== false;
  const disableHighlighting = params.disableHighlighting === true;
  const disableCache = params.disableCache === true;
  let cacheKey: string | null = null;
  if (!disableCache) {
    cacheKey = [
      disableHighlighting ? 'plain' : 'highlight',
      className || '',
      lang || '',
      params.headerLabel || '',
      params.headerDetail || '',
      showCopyButton ? 'copy' : 'nocopy',
      disableHighlighting ? 'plain' : 'highlight',
      params.text,
      copyText,
    ].join('\u0000');
    const cached = getCachedValue(codeBlockHtmlCache, cacheKey);
    if (cached !== undefined) return cached;
  }

  // Keep streaming HTML independent of asynchronous token results so completion does
  // not replace stable nodes just because their code has since been highlighted.
  const resolvedLanguage = !disableHighlighting && resolveCodeLanguage(lang);
  const cachedHighlight =
    !disableCache && resolvedLanguage ? highlightCode(params.text, resolvedLanguage) : null;
  const highlighted = cachedHighlight ?? escapeHtml(params.text);
  const headerLabel = params.headerLabel ?? lang;
  const langLabel = headerLabel
    ? `<span class="code-block-lang">${escapeHtml(headerLabel)}</span>`
    : '';
  const headerDetail = params.headerDetail
    ? `<span class="code-block-detail">${escapeHtml(params.headerDetail)}</span>`
    : '';
  const copyBtn = showCopyButton
    ? `<button type="button" class="code-block-copy-btn" ${TRUSTED_RENDERER_ATTRIBUTE} data-copy data-copy-text="${encodeCopyPayload(copyText)}" aria-label="Copy code" title="Copy code"></button>`
    : '';
  const header =
    langLabel || headerDetail || copyBtn
      ? `<div class="code-block-header">${langLabel}${headerDetail}${copyBtn}</div>`
      : '';
  const langAttr = lang ? ` ${TRUSTED_RENDERER_ATTRIBUTE} data-lang="${escapeHtml(lang)}"` : '';
  const classAttr = ['interactive-result-code-block', className].filter(Boolean).join(' ');
  const highlightAttr =
    !disableHighlighting && lang && cachedHighlight === null
      ? ` ${TRUSTED_RENDERER_ATTRIBUTE} data-highlight-lang="${escapeHtml(lang)}"`
      : '';
  const html = `<div class="${classAttr}"${langAttr}>${header}<pre class="code-block"><code class="hljs"${highlightAttr}>${highlighted}</code></pre></div>`;

  if (cacheKey !== null && !highlightAttr) setCachedValue(codeBlockHtmlCache, cacheKey, html);
  return html;
}

function encodeCopyPayload(value: string) {
  return encodeURIComponent(value);
}

function decodeCopyPayload(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sanitizeCopyText(value: string) {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[^\t\n -\uFFFF]/g, '')
    .slice(0, MAX_COPY_TEXT_LENGTH);
}

function trimTrailingSlashes(value: string) {
  return value.replace(/\/+$/, '');
}

function isAbsolutePath(path: string) {
  const normalizedPath = normalizePath(path);
  return normalizedPath.startsWith('/') || /^[A-Za-z]:\//.test(normalizedPath);
}

type ParsedFileReference = FileReference & { lineSuffix?: string };

function splitPathReference(raw: string): ParsedFileReference | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const match = trimmed.match(/^(.*?)\s+\(line ([1-9]\d*)(?:-([1-9]\d*))?\)$/i);
  if (match) {
    return {
      path: match[1]!,
      line: parseInt(match[2]!, 10),
      endLine: match[3] ? Math.max(Number(match[2]), Number(match[3])) : undefined,
      lineSuffix: ` (line ${match[2]}${match[3] ? `-${match[3]}` : ''})`,
    };
  }

  const colonMatch = trimmed.match(/^(.*):([1-9]\d*)(?:-([1-9]\d*))?$/);
  if (!colonMatch) return { path: trimmed };

  return {
    path: colonMatch[1]!,
    line: parseInt(colonMatch[2]!, 10),
    endLine: colonMatch[3] ? Math.max(Number(colonMatch[2]), Number(colonMatch[3])) : undefined,
    lineSuffix: ` (line ${colonMatch[2]}${colonMatch[3] ? `-${colonMatch[3]}` : ''})`,
  };
}

function toAbsolutePath(path: string) {
  if (isAbsolutePath(path)) return normalizePath(path);

  const workspacePath = renderMarkdownContext?.directory || state.editorContext.workspacePath;
  if (!workspacePath) return normalizePath(path);

  const relativePath = normalizePath(path).replace(/^\.\//, '');
  if (relativePath === '.') return normalizePath(workspacePath);
  return `${trimTrailingSlashes(normalizePath(workspacePath))}/${relativePath}`;
}

function buildFileLink(raw: string, fromHref = false) {
  const parsed = fromHref ? parseLocalFileHref(raw) : splitPathReference(raw);
  if (!parsed) return null;

  const absolutePath = toAbsolutePath(parsed.path);
  const canonicalPath = `${getLeafPathName(parsed.path)}${parsed.lineSuffix ?? ''}`;
  const payload = JSON.stringify({
    path: normalizePath(parsed.path),
    line: parsed.line,
    endLine: parsed.endLine,
    fragment: parsed.fragment,
  });
  const href = fileReferenceHref({ ...parsed, path: absolutePath });
  const title = `${absolutePath}${parsed.lineSuffix ?? (parsed.fragment ? `#${parsed.fragment}` : '')}`;

  return {
    href,
    payload,
    label: fromHref ? canonicalPath : raw.trim(),
    title,
  };
}

function stripPrivateAttributesFromRawHtml(html: string) {
  let result = '';
  let index = 0;

  while (index < html.length) {
    const tagStart = html.indexOf('<', index);
    if (tagStart < 0) return result + html.slice(index);
    result += html.slice(index, tagStart);

    const first = html[tagStart + 1];
    if (!first || first === '/' || first === '!' || first === '?' || !/[A-Za-z]/.test(first)) {
      result += '<';
      index = tagStart + 1;
      continue;
    }

    let cursor = tagStart + 1;
    while (cursor < html.length && !/[\t\n\f\r />]/.test(html[cursor]!)) cursor += 1;
    result += html.slice(tagStart, cursor);

    while (cursor < html.length) {
      const attributeStart = cursor;
      while (cursor < html.length && /[\t\n\f\r ]/.test(html[cursor]!)) cursor += 1;
      if (cursor >= html.length || html[cursor] === '>') {
        result += html.slice(attributeStart, Math.min(cursor + 1, html.length));
        index = Math.min(cursor + 1, html.length);
        break;
      }
      if (html[cursor] === '/' && html[cursor + 1] === '>') {
        result += html.slice(attributeStart, cursor + 2);
        index = cursor + 2;
        break;
      }

      const nameStart = cursor;
      while (cursor < html.length && !/[\t\n\f\r />=]/.test(html[cursor]!)) cursor += 1;
      if (cursor === nameStart) {
        cursor += 1;
        result += html.slice(attributeStart, cursor);
        index = cursor;
        continue;
      }
      const attributeName = html.slice(nameStart, cursor).toLowerCase();
      while (cursor < html.length && /[\t\n\f\r ]/.test(html[cursor]!)) cursor += 1;
      if (html[cursor] === '=') {
        cursor += 1;
        while (cursor < html.length && /[\t\n\f\r ]/.test(html[cursor]!)) cursor += 1;
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          cursor += 1;
          while (cursor < html.length && html[cursor] !== quote) cursor += 1;
          if (cursor < html.length) cursor += 1;
        } else {
          while (cursor < html.length && !/[\t\n\f\r >]/.test(html[cursor]!)) cursor += 1;
        }
      }

      if (!attributeName.startsWith('data-')) result += html.slice(attributeStart, cursor);
      index = cursor;
    }

    if (cursor >= html.length) index = cursor;
  }

  return result;
}

renderer.html = function ({ text }: { text: string }) {
  return renderMarkdownContext?.escapeHtml
    ? escapeHtml(text)
    : stripPrivateAttributesFromRawHtml(text);
};

renderer.list = function (token: Tokens.List) {
  const html = marked.Renderer.prototype.list.call(this, token);
  if (!token.ordered) return html;
  // Size the number column in the HTML, so row measurement never sees a later indent change.
  const digits = String(Number(token.start) + token.items.length - 1).length;
  if (digits < 2) return html;
  return html.replace('<ol', `<ol class="markdown-ordered-digits-${digits > 4 ? 'many' : digits}"`);
};

renderer.listitem = function (item: Tokens.ListItem) {
  const className = item.task ? ' class="task-list-item"' : '';
  return `<li${className}>${this.parser.parse(item.tokens)}</li>\n`;
};

renderer.paragraph = function ({ tokens }: Tokens.Paragraph) {
  // CSS :only-child ignores text nodes, so inline emphasis cannot identify a heading.
  const className =
    tokens.length === 1 && tokens[0]?.type === 'strong' ? ' class="markdown-bold-heading"' : '';
  return `<p${className}>${this.parser.parseInline(tokens)}</p>\n`;
};

renderer.blockquote = function ({ text, tokens }: Tokens.Blockquote) {
  // Keep the quoted Markdown source so the native context menu can copy the whole quote.
  const copyText = sanitizeCopyText(text.trim());
  const copyAttr = copyText
    ? ` ${TRUSTED_RENDERER_ATTRIBUTE} data-copy-text="${encodeCopyPayload(copyText)}"`
    : '';
  return `<blockquote${copyAttr}>\n${this.parser.parse(tokens)}</blockquote>\n`;
};

renderer.checkbox = function ({ checked }: { checked: boolean }) {
  const label = checked ? 'Completed task' : 'Incomplete task';
  const check = checked
    ? '<path d="M7 12.5L10 15.5L17 8.5" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"></path>'
    : '';
  return `<span class="markdown-task-checkbox markdown-task-checkbox-${checked ? 'checked' : 'unchecked'}" role="img" aria-label="${label}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 20.4V3.6C3 3.26863 3.26863 3 3.6 3H20.4C20.7314 3 21 3.26863 21 3.6V20.4C21 20.7314 20.7314 21 20.4 21H3.6C3.26863 21 3 20.7314 3 20.4Z" stroke="currentColor" stroke-width="1.5"></path>${check}</svg></span>`;
};

renderer.code = function ({ text, lang }: { text: string; lang?: string }) {
  if (lang?.trim().toLowerCase() === 'mermaid' && text.length <= MAX_MERMAID_SOURCE_LENGTH) {
    if (
      renderMarkdownContext?.disableCodeHighlighting &&
      !renderMarkdownContext.allowMermaidHydration
    ) {
      return '<div class="mermaid-diagram mermaid-diagram-pending"><div class="mermaid-diagram-status"><span>Rendering diagram...</span></div></div>';
    }
    const fallback = renderCodeBlockHtml({
      text,
      lang,
      copyText: text,
      className: 'mermaid-diagram-fallback',
      disableHighlighting: true,
      disableCache: renderMarkdownContext?.disableCache,
    }).replace(
      '<div class="interactive-result-code-block',
      '<div hidden class="interactive-result-code-block'
    );
    return `<div class="mermaid-diagram" ${TRUSTED_RENDERER_ATTRIBUTE} data-mermaid-source="${encodeCopyPayload(text)}"><div class="mermaid-diagram-status"><span>Rendering diagram...</span></div>${fallback}</div>`;
  }

  const workspacePath = state.editorContext.workspacePath || '';
  const normalizedText = SHELL_LANGS.has((lang || '').toLowerCase())
    ? formatCommandDisplay(text, workspacePath || null)
    : text;
  return renderCodeBlockHtml({
    text: normalizedText,
    lang,
    copyText: normalizedText,
    disableHighlighting: renderMarkdownContext?.disableCodeHighlighting,
    disableCache: renderMarkdownContext?.disableCache,
  });
};

renderer.codespan = function ({ text }: { text: string }) {
  if (!renderMarkdownContext?.disablePathLinkify && isLikelyFilePathReference(text)) {
    const link = buildFileLink(text);
    if (link) {
      return `<a href="${escapeHtml(link.href)}" class="file-path-link" ${TRUSTED_RENDERER_ATTRIBUTE} data-inferred-code-path data-file="${escapeHtml(link.payload)}" title="${escapeHtml(link.title)}">${escapeHtml(link.label)}</a>`;
    }
  }

  const symbol = !renderMarkdownContext?.disablePathLinkify && parseCitationSymbol(text);
  if (symbol) {
    // Scope is part of the cached HTML so a project change replaces old candidates,
    // even when the visible code text is identical. Pending results cannot cross projects.
    const candidate = JSON.stringify([renderMarkdownContext?.directory || '', symbol]);
    return `<code ${TRUSTED_RENDERER_ATTRIBUTE} data-citation-symbol="${escapeHtml(candidate)}">${escapeHtml(text)}</code>`;
  }
  return `<code>${escapeHtml(text)}</code>`;
};

function isLabelEmphasis(token: Token): token is Tokens.Strong | Tokens.Em | Tokens.Del {
  return token.type === 'strong' || token.type === 'em' || token.type === 'del';
}

// Preserve emphasis without letting the normal codespan renderer create a second file link.
function renderFileLinkLabel(raw: string, tokens: Token[], canonicalPath?: string): string {
  if (!tokens.some(isLabelEmphasis)) {
    const label = raw
      .trim()
      .replace(/^<code>([\s\S]*)<\/code>$/i, '$1')
      .replace(/^`+|`+$/g, '')
      .trim();
    return escapeHtml(
      canonicalPath && (!label || FILE_PATH_REFERENCE_RE.test(label)) ? canonicalPath : label
    );
  }

  return tokens
    .map((token) => {
      if (!isLabelEmphasis(token))
        return escapeHtml(token.type === 'codespan' ? token.text : token.raw);
      const inner = renderFileLinkLabel(
        token.text,
        token.tokens,
        tokens.length === 1 ? canonicalPath : undefined
      );
      return `<${token.type}>${inner}</${token.type}>`;
    })
    .join('');
}

renderer.link = function ({ href, text: rawText, title, tokens }) {
  const link = buildFileLink(href, true);
  if (link) {
    const titleAttr = ` title="${escapeHtml(title || link.title)}"`;
    const label = renderFileLinkLabel(rawText, tokens, link.label);
    return `<a href="${escapeHtml(link.href)}" class="file-path-link" ${TRUSTED_RENDERER_ATTRIBUTE} data-file="${escapeHtml(link.payload)}"${titleAttr}>${label}</a>`;
  }

  const text = this.parser.parseInline(tokens);
  if (renderMarkdownContext?.escapeHtml && href.startsWith('mailto:')) return text;
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
  return `<a href="${escapeHtml(href)}"${titleAttr}>${text}</a>`;
};

renderer.image = function ({ href, text }: { href: string; text: string; title?: string | null }) {
  if (parseLocalImagePath(href))
    return `<span ${TRUSTED_RENDERER_ATTRIBUTE} data-local-image="${escapeHtml(encodeURIComponent(href))}" alt="${escapeHtml(text)}">${escapeHtml(text)}</span>`;
  const url = parseRemoteImageUrl(href);
  if (!url) return escapeHtml(text);
  return `<span ${TRUSTED_RENDERER_ATTRIBUTE} data-remote-image="${escapeHtml(encodeURIComponent(url.href))}" alt="${escapeHtml(text)}">${escapeHtml(text)}</span>`;
};

/** Drop an unavailable local image frame, and its paragraph when the image was its only content. */
function hideUnavailableLocalImage(element: HTMLElement) {
  element.hidden = true;
  const paragraph = element.parentElement;
  if (paragraph?.localName !== 'p') return;
  const onlyImages = Array.from(paragraph.childNodes).every((node) =>
    node instanceof HTMLElement
      ? node.hidden && node.hasAttribute('data-local-image')
      : node.nodeType === Node.TEXT_NODE && !node.textContent?.trim()
  );
  if (onlyImages) paragraph.hidden = true;
}

marked.setOptions({
  renderer,
  tokenizer,
  gfm: true,
  breaks: false,
});
marked.use({
  hooks: {
    processAllTokens(tokens) {
      if (renderMarkdownContext?.unfinishedLine) deferStreamingTableLine(tokens);
      return tokens;
    },
    emStrongMask(src) {
      // Keep quoted emphasis markers literal without changing source offsets or code content.
      return src.replace(/(["'])(\*+|_+)\1/g, (match) => match.replace(/[*_]/g, 'a'));
    },
  },
  extensions: [
    {
      name: 'inlineKatex',
      level: 'inline',
      start(src) {
        for (let index = src.indexOf('$'); index !== -1; index = src.indexOf('$', index + 1)) {
          if (hasInlineMathOpeningBoundary(src, index) && INLINE_MATH_RE.test(src.slice(index))) {
            return index;
          }
        }
        return undefined;
      },
      tokenizer(src) {
        const match = INLINE_MATH_RE.exec(src);
        const text = match?.[2]?.trim();
        if (!match || !text) return undefined;
        return {
          type: 'inlineKatex',
          raw: match[0],
          text,
          displayMode: match[1] === '$$',
        };
      },
      renderer(token) {
        return renderKatex(getString(token.text), {
          ...KATEX_RENDER_OPTIONS,
          displayMode: token.displayMode === true,
        });
      },
    },
    {
      name: 'displayKatexBlock',
      level: 'block',
      start(src) {
        const index = src.indexOf('\n$$');
        return index === -1 ? undefined : index + 1;
      },
      tokenizer(src) {
        const match = DISPLAY_MATH_BLOCK_RE.exec(src);
        if (!match) return undefined;
        const text = match[1]?.trim();
        if (!text) return undefined;
        return {
          type: 'displayKatexBlock',
          raw: match[0],
          text,
        };
      },
      renderer(token) {
        const text = getString(token.text);
        return text ? `${renderKatex(text, { ...KATEX_RENDER_OPTIONS, displayMode: true })}\n` : '';
      },
    },
  ],
});

const PATH_SEPARATOR_SOURCE = String.raw`[\\/]`;
const PATH_SEGMENT_CHARS_SOURCE = String.raw`[\w.@+-]`;
const PATH_SEGMENT_SOURCE = String.raw`${PATH_SEGMENT_CHARS_SOURCE}+`;
const PATH_ROOT_SOURCE = String.raw`(?:[A-Za-z]:[\\/]|\/|\.\.?[\\/])`;
const FILE_NAME_SOURCE = String.raw`(?:[\w.@+-]+\.[\w]+|dockerfile|license|makefile|\.(?:gitignore|npmrc|nvmrc))`;
const FILE_LINE_SUFFIX_SOURCE = String.raw`(?::\d+(?:-\d+)?|\s+\(line \d+(?:-\d+)?\))?`;
const FILE_PATH_REFERENCE_SOURCE = String.raw`(?:${PATH_ROOT_SOURCE})?(?:${PATH_SEGMENT_SOURCE}${PATH_SEPARATOR_SOURCE})*${FILE_NAME_SOURCE}${FILE_LINE_SUFFIX_SOURCE}`;
const FILE_PATH_RE = new RegExp(
  '(?:^|[\\s(])(`?)(' + FILE_PATH_REFERENCE_SOURCE + ')(`?)(?=[\\s),.<]|$)',
  'gi'
);
const FILE_PATH_REFERENCE_RE = new RegExp(`^${FILE_PATH_REFERENCE_SOURCE}$`, 'i');
const FILE_PATH_CANDIDATE_RE = /\.[A-Za-z0-9]+(?::\d+(?:-\d+)?)?/;
const TRAILING_PATH_SOURCE = String.raw`(?:${PATH_ROOT_SOURCE}(?:${PATH_SEGMENT_SOURCE}${PATH_SEPARATOR_SOURCE})*${PATH_SEGMENT_CHARS_SOURCE}*|(?:${PATH_SEGMENT_SOURCE}${PATH_SEPARATOR_SOURCE})+${PATH_SEGMENT_CHARS_SOURCE}*)(?::\d*)?`;
const TRAILING_BARE_PATH_CANDIDATE_RE = new RegExp(`(?:^|[\\s(])(${TRAILING_PATH_SOURCE})$`);
const TRAILING_BARE_FILE_CANDIDATE_RE = /(?:^|[\s(])((?:[\w@+-]+\.)+[A-Za-z0-9]+)$/;
const TRAILING_BARE_URL_CANDIDATE_RE = /(?:^|[\s(])((?:https?:\/\/|www\.)[^\s<]*)$/i;
const TRAILING_ANGLE_URL_CANDIDATE_RE = /(?:^|\s)(<https?:\/\/[^>\s]*)$/i;
const STREAMING_MARKDOWN_PENDING_MARKER = 'VARROPENDINGMARKDOWNPLACEHOLDER';
const SPECIAL_FILE_NAMES = new Set([
  '.gitignore',
  '.npmrc',
  '.nvmrc',
  'dockerfile',
  'license',
  'makefile',
]);
const CANONICAL_SPECIAL_FILE_NAMES = new Set([
  '.gitignore',
  '.npmrc',
  '.nvmrc',
  'Dockerfile',
  'LICENSE',
  'Makefile',
]);
const MARKDOWN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

function getLocalFilePath(href: string): string | null {
  if (!href || href.startsWith('//')) return null;
  if (/^file:\/\//i.test(href)) {
    try {
      const url = new URL(href);
      const path = decodeURIComponent(url.pathname);
      if (url.hostname && url.hostname !== 'localhost') return `//${url.hostname}${path}`;
      return path.replace(/^\/([A-Za-z]:\/)/, '$1');
    } catch {
      // Malformed file URIs must not become actionable paths.
      return null;
    }
  }
  // oxlint-disable-next-line no-control-regex -- Reject control characters rather than treating them as paths.
  if (!/^[A-Za-z]:[/\\]/.test(href) && /[\u0000-\u001f?#]/.test(href)) return null;
  try {
    return decodeURIComponent(href);
  } catch {
    // Bare paths can contain literal percent signs rather than URI escapes.
    return href;
  }
}

function parseLocalFileHref(href: string): ParsedFileReference | null {
  // Check the scheme before :12 can be mistaken for a line reference.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^(?:file:\/\/|[a-z]:[/\\])/i.test(href)) return null;
  // Split before decoding so an encoded # or colon stays part of the filename.
  const hash = href.indexOf('#');
  const parsed = hash < 0 ? splitPathReference(href) : { path: href.slice(0, hash) };
  if (!parsed) return null;
  const path = getLocalFilePath(parsed.path);
  if (!path) return null;
  if (hash < 0) return { ...parsed, path };

  const rawFragment = href.slice(hash + 1);
  const range = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/i.exec(rawFragment);
  if (range) {
    const line = Number(range[1]);
    return {
      path,
      line,
      endLine: range[2] ? Math.max(line, Number(range[2])) : undefined,
      lineSuffix: ` (line ${range[1]}${range[2] ? `-${range[2]}` : ''})`,
    };
  }
  try {
    const fragment = decodeURIComponent(rawFragment);
    return fileFragmentKind(path, fragment) ? { path, fragment } : null;
  } catch {
    return null;
  }
}

function isLikelyFilePathReference(raw: string, requireCanonicalSpecialName = false): boolean {
  const parsed = splitPathReference(raw);
  if (!parsed || !FILE_PATH_REFERENCE_RE.test(raw.trim())) return false;

  const path = normalizePath(parsed.path);
  if (path.includes('/') || isAbsolutePath(path)) return true;

  const filename = getLeafPathName(path);
  const normalizedFilename = filename.toLowerCase();
  if (SPECIAL_FILE_NAMES.has(normalizedFilename)) {
    return !requireCanonicalSpecialName || CANONICAL_SPECIAL_FILE_NAMES.has(filename);
  }
  return hasRecognizedFileType(normalizedFilename);
}

/**
 * @param removedDriveLetterHref Raw-HTML drive-letter href that DOMPurify removed. It is
 * used only for local-file parsing, never as an external or unparsed href.
 */
function sanitizeAnchorHref(anchor: HTMLAnchorElement, removedDriveLetterHref?: string) {
  anchor.removeAttribute('data-vscode-context');
  anchor.classList.remove('external-link');
  for (const icon of Array.from(anchor.querySelectorAll('.external-link-icon, .file-path-icon'))) {
    icon.remove();
  }

  const href = anchor.getAttribute('href')?.trim() || '';
  const localHref = anchor.hasAttribute('href') ? href : (removedDriveLetterHref ?? '');
  let reference = anchor.dataset.file ? null : parseLocalFileHref(localHref);
  if (anchor.dataset.file) {
    // Generated payloads already hold filesystem paths. Do not decode them again.
    // They also survive DOMPurify stripping Windows drive-letter hrefs.
    try {
      const payload = asRecord(JSON.parse(anchor.dataset.file));
      const path = getString(payload?.path);
      if (path) reference = { path };
    } catch {
      // A malformed optional file payload must not supply native menu context.
    }
  }
  const text = anchor.textContent || anchor.querySelector('img')?.getAttribute('alt') || '';
  anchor.setAttribute('data-vscode-context', getLinkContext(text));
  if (reference) {
    anchor.setAttribute(
      'data-vscode-context',
      getLinkContext(text, { path: toAbsolutePath(reference.path) })
    );
    if (!anchor.dataset.file) {
      anchor.dataset.file = JSON.stringify({
        path: reference.path,
        line: reference.line,
        endLine: reference.endLine,
        fragment: reference.fragment,
      });
      anchor.setAttribute('href', fileReferenceHref(reference));
    }
    anchor.removeAttribute('data-external');
    if (anchor.classList.contains('file-path-link')) {
      prependLinkIcon(anchor, createFileTypeIconElement(reference.path), true);
      middleTruncatePathLabel(anchor);
    }
    return;
  }

  if (isSafeExternalHref(href)) {
    anchor.setAttribute('href', href);
    anchor.setAttribute('data-vscode-context', getExternalLinkContext(href, text));
    anchor.setAttribute('data-external', 'true');
    anchor.classList.add('external-link');
    const image = anchor.querySelector('img');
    if (image) {
      const label = image.getAttribute('alt')?.trim();
      if (label) anchor.setAttribute('aria-label', label);
      return;
    }
    prependLinkIcon(anchor, createExternalLinkIconElement());
    return;
  }

  anchor.removeAttribute('href');
  anchor.removeAttribute('data-external');
}

/** A file link hint adds nothing when the label already shows the same path in full. */
function isFileLinkHintRedundant(anchor: HTMLAnchorElement, hint: string): boolean {
  return anchor.textContent?.trim() === hint && !isPathLabelTruncated(anchor);
}

function prependLinkIcon(anchor: HTMLAnchorElement, icon: HTMLElement, keepFirstWord = false) {
  anchor.setAttribute('aria-label', anchor.textContent ?? '');
  const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
  let firstText = walker.nextNode();
  while (firstText instanceof Text && firstText.data.length === 0) firstText = walker.nextNode();
  if (!(firstText instanceof Text)) {
    anchor.prepend(icon);
    return;
  }

  const leadingText = keepFirstWord
    ? (firstText.data.match(/^\S+/)?.[0] ?? '')
    : (Array.from(firstText.data)[0] ?? '');
  if (!leadingText) {
    anchor.prepend(icon);
    return;
  }

  firstText.data = firstText.data.slice(leadingText.length);
  const leadingContent = document.createElement('span');
  leadingContent.className = 'link-leading-content';
  const leadingLabel = document.createElement('span');
  leadingLabel.className = 'link-leading-label';
  leadingLabel.textContent = leadingText;
  leadingContent.append(icon, leadingLabel);
  firstText.before(leadingContent);
}

// Chromium allows breaks on either side of atomic inline boxes, even next to brackets or
// commas. Group the punctuation outside the anchor so it stays plain, selectable prose.
function keepLinkPunctuation(anchor: HTMLAnchorElement) {
  const before = anchor.previousSibling;
  const after = anchor.nextSibling;
  const opening = before instanceof Text ? before.data.match(/[\p{Ps}\p{Pi}]$/u)?.[0] : undefined;
  const closing =
    after instanceof Text
      ? after.data.match(/^[\p{Pe}\p{Pf}.,;:!?…。，、！？；：]+/u)?.[0]
      : undefined;
  if ((!opening && !closing) || anchor.closest('table')) return;

  const path = anchor.firstElementChild?.classList.contains('path-middle-truncate');
  const atomic =
    path || anchor.querySelector('.link-leading-label')?.textContent === anchor.textContent;
  if (!atomic && !opening) return;

  const group = document.createElement('span');
  anchor.replaceWith(group);
  if (opening && before instanceof Text)
    before.deleteData(before.length - opening.length, opening.length);
  if (closing && after instanceof Text) after.deleteData(0, closing.length);
  if (path) {
    // Keep the anchor inline inside the shrinking flex item so its hover border stays on the text.
    group.className = 'path-with-punctuation';
    const label = document.createElement('span');
    label.append(anchor);
    group.append(opening ?? '', label, closing ?? '');
  } else {
    group.className = atomic ? 'link-with-punctuation' : 'link-with-opening';
    group.append(opening ?? '', anchor, closing ?? '');
  }
}

function linkifySessionReferences(fragment: DocumentFragment) {
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  while (walker.nextNode()) {
    // SAFETY: The surrounding shape or discriminator check establishes the Text contract used below.
    const node = walker.currentNode as Text;
    const parent = node.parentElement;
    if (!parent || parent.closest('a, button, code, pre, .katex')) continue;
    textNodes.push(node);
  }

  for (const node of textNodes) {
    const segments = splitSessionReferenceText(node.data);
    if (!segments.some((segment) => segment.type === 'session')) continue;

    const replacement = document.createDocumentFragment();
    for (const segment of segments) {
      if (segment.type === 'text') {
        replacement.append(document.createTextNode(segment.content));
        continue;
      }

      const anchor = document.createElement('a');
      anchor.className = 'session-reference-link';
      anchor.href = segment.reference.href;
      anchor.dataset.sessionId = segment.reference.id;
      anchor.dataset.sessionDirectory = segment.reference.directory;
      if (segment.reference.external) anchor.dataset.sessionExternal = 'true';
      anchor.dataset.copyMarker = segment.reference.marker;
      anchor.title = segment.reference.external
        ? `Open project folder ${segment.reference.directory}`
        : `Open session ${segment.reference.id}`;
      const icon = createMaterialChipIconElement('session', 'session-reference-icon');
      const label = document.createElement('span');
      label.textContent = segment.reference.title;
      const firstWord = segment.reference.title.match(/^\S+/)?.[0] ?? '';
      const leadingContent = document.createElement('span');
      leadingContent.className = 'link-leading-content';
      const leadingLabel = document.createElement('span');
      leadingLabel.className = 'link-leading-label';
      leadingLabel.textContent = firstWord;
      leadingContent.append(icon, leadingLabel);
      label.textContent = segment.reference.title.slice(firstWord.length);
      anchor.append(leadingContent, label);
      if (segment.reference.folderLabel) {
        const folderLabel = document.createElement('span');
        folderLabel.className = 'session-reference-folder';
        folderLabel.textContent = ` · ${segment.reference.folderLabel}`;
        anchor.append(folderLabel);
      }
      anchor.setAttribute('data-vscode-context', getLinkContext(anchor.textContent ?? ''));
      replacement.append(anchor);
    }
    node.replaceWith(replacement);
  }
}

function rehydrateKatexMath(fragment: DocumentFragment) {
  for (const element of Array.from(fragment.querySelectorAll<HTMLElement>('.katex'))) {
    const annotation = element.querySelector('annotation[encoding="application/x-tex"]');
    const tex = annotation?.textContent;
    if (!tex) continue;

    const displayMode =
      element.closest('.katex-display') !== null ||
      element.querySelector('math[display="block"]') !== null;
    const rendered = renderKatex(tex, { ...KATEX_RENDER_OPTIONS, displayMode });
    const template = document.createElement('template');
    template.innerHTML = rendered;
    const wrapper = template.content.firstElementChild;
    const replacement =
      displayMode && wrapper?.classList.contains('katex-display')
        ? wrapper.querySelector('.katex')
        : wrapper;
    if (replacement) element.replaceWith(replacement);
  }
}

// Markdown owns its sanitizer so the href hook below never runs for Mermaid SVGs.
const markdownPurifier = DOMPurify(window);
/** Raw-HTML anchors whose Windows drive-letter href DOMPurify removed. */
const removedDriveLetterHrefs = new WeakMap<Element, string>();
const WINDOWS_DRIVE_HREF_RE = /^[A-Za-z]:[\\/]/;

// DOMPurify reads C:/ as an unknown `c:` scheme and still removes the href; this hook
// does not keep it. The value is only used if local-file parsing accepts it as a file.
markdownPurifier.addHook('uponSanitizeAttribute', (node, event) => {
  if (node.nodeName !== 'A' || event.attrName !== 'href') return;
  if (WINDOWS_DRIVE_HREF_RE.test(event.attrValue)) {
    removedDriveLetterHrefs.set(node, event.attrValue);
  }
});

export const markdownPurifierForTests = markdownPurifier;

function sanitizeHtml(
  html: string,
  disableCache: boolean,
  sessionContextKey: string,
  disablePathLinkify: boolean
): string {
  const cacheKey = JSON.stringify([
    renderMarkdownContext?.directory || '',
    sessionContextKey,
    disablePathLinkify,
    html,
  ]);
  if (!disableCache) {
    const cached = getCachedValue(sanitizeHtmlCache, cacheKey);
    if (cached !== undefined) return cached;
  }

  // Take the sanitized DOM rather than a string: re-parsing DOMPurify's own
  // output to rewrite anchors would hand the result back to the HTML parser a
  // second time, which is where mutation-XSS lives. Mutating the fragment
  // DOMPurify vetted keeps a single parse/serialize round trip.
  const fragment = markdownPurifier.sanitize(html, {
    ALLOWED_TAGS: [...ALLOWED_HTML_TAGS, ...KATEX_HTML_TAGS],
    ALLOWED_ATTR: [...ALLOWED_HTML_ATTRIBUTES, ...KATEX_HTML_ATTRIBUTES],
    ALLOW_DATA_ATTR: false,
    FORBID_ATTR: ['style'],
    RETURN_DOM_FRAGMENT: true,
  });
  if (!fragment) throw new Error('Markdown sanitization returned no document fragment');

  // Restore KaTeX's layout styles from TeX after sanitization, without allowing
  // model-authored style attributes through the general Markdown sanitizer.
  rehydrateKatexMath(fragment);

  const privateSelector = PRIVATE_RENDERER_ATTRIBUTES.map((name) => `[${name}]`).join(',');
  for (const element of Array.from(fragment.querySelectorAll<HTMLElement>(privateSelector))) {
    if (element.hasAttribute(TRUSTED_RENDERER_ATTRIBUTE)) continue;
    for (const attribute of PRIVATE_RENDERER_ATTRIBUTES) element.removeAttribute(attribute);
  }
  const illustrativeBlocks = new Map<Element, boolean>();
  for (const code of fragment.querySelectorAll('code[data-citation-symbol]')) {
    const block = code.closest('p, li, td, th, h1, h2, h3, h4, h5, h6');
    if (block && hasIllustrativePathProse(block)) code.removeAttribute('data-citation-symbol');
  }
  for (const anchor of fragment.querySelectorAll('a[data-inferred-code-path]')) {
    const block = anchor.closest('p, li, td, th, h1, h2, h3, h4, h5, h6');
    if (block && !illustrativeBlocks.has(block)) {
      illustrativeBlocks.set(block, hasIllustrativePathProse(block));
    }
    anchor.removeAttribute('data-inferred-code-path');
    if (!block || !illustrativeBlocks.get(block)) continue;
    const code = document.createElement('code');
    code.textContent = anchor.textContent;
    anchor.replaceWith(code);
  }
  for (const element of Array.from(
    fragment.querySelectorAll<HTMLElement>(`[${TRUSTED_RENDERER_ATTRIBUTE}]`)
  )) {
    element.removeAttribute(TRUSTED_RENDERER_ATTRIBUTE);
  }
  // Raw HTML blockquotes lost data-copy-text above, so only renderer-built quotes get the menu.
  for (const quote of Array.from(fragment.querySelectorAll<HTMLElement>('blockquote'))) {
    const copyText = quote.dataset.copyText;
    quote.removeAttribute('data-copy-text');
    if (copyText) {
      quote.setAttribute('data-vscode-context', getQuoteContext(decodeCopyPayload(copyText)));
    }
  }

  for (const anchor of Array.from(fragment.querySelectorAll<HTMLAnchorElement>('a'))) {
    sanitizeAnchorHref(anchor, removedDriveLetterHrefs.get(anchor));
  }
  if (!disablePathLinkify) linkifyPaths(fragment);
  linkifySessionReferences(fragment);
  for (const anchor of fragment.querySelectorAll<HTMLAnchorElement>(
    'a.file-path-link, a.external-link, a.session-reference-link'
  )) {
    keepLinkPunctuation(anchor);
  }

  const container = document.createElement('div');
  container.append(fragment);
  // Virtual rows can measure immediately on mount, before Markdown hydration runs.
  // Prepare tables in the cached HTML so remounting cannot change a measured table's layout.
  prepareMarkdownTables(container);
  const result = container.innerHTML;

  if (!disableCache) setCachedValue(sanitizeHtmlCache, cacheKey, result);
  return result;
}

function hasIllustrativePathProse(block: Element): boolean {
  // Only prose supplies intent cues. A directory named examples must still be linkable.
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let prose = '';
  while (walker.nextNode()) {
    const node = walker.currentNode;
    // Keep reference positions without interpreting words inside their filenames as prose.
    if (node.parentElement?.closest('a[data-inferred-code-path]')) prose += '\uFFFC';
    else if (!node.parentElement?.closest('a, code, pre')) prose += node.textContent;
  }
  if (
    /\b(?:for example|for instance|suppose|hypothetical(?:ly)?|illustrative)\b|\be\.g\.|\bexamples?\s*:|\b(?:example|sample|placeholder)\s+(?:paths?|files?|filenames?|references?)\b/i.test(
      prose
    )
  ) {
    return true;
  }
  // Require the comparison between paths, not an instruction such as "You can open A and B".
  return /\uFFFC[^\uFFFC]*?(?:\b(?:becomes?|instead of|rather than|versus)\b|\b(?:can|could|would|might)\b[^\uFFFC]*?\b(?:copy|display|resolve|open|show|point)\b)[^\uFFFC]*?\uFFFC/i.test(
    prose
  );
}

function renderMarkdownHtml(
  content: string,
  options?: {
    unfinishedLine?: boolean;
    directory?: string;
    disablePathLinkify?: boolean;
    disableCodeHighlighting?: boolean;
    disableCache?: boolean;
    allowMermaidHydration?: boolean;
    escapeHtml?: boolean;
  }
): string {
  const previousRenderMarkdownContext = renderMarkdownContext;
  renderMarkdownContext = {
    unfinishedLine: options?.unfinishedLine === true,
    directory: options?.directory || state.editorContext.workspacePath || '',
    disablePathLinkify: options?.disablePathLinkify === true,
    disableCodeHighlighting: options?.disableCodeHighlighting === true,
    disableCache: options?.disableCache === true,
    allowMermaidHydration: options?.allowMermaidHydration === true,
    escapeHtml: options?.escapeHtml === true,
  };
  try {
    // SAFETY: The surrounding shape or discriminator check establishes the string contract used below.
    const parsed = marked.parse(content) as string;
    const sessionContextKey = getSessionReferenceContextKey(content);
    return sanitizeHtml(
      parsed,
      options?.disableCache === true,
      sessionContextKey,
      options?.disablePathLinkify === true
    );
  } catch {
    return `<p>${escapeHtml(content)}</p>`;
  } finally {
    renderMarkdownContext = previousRenderMarkdownContext;
  }
}

function cloneFenceState(fence: MarkdownFenceState | null): MarkdownFenceState | null {
  return fence ? { ...fence } : null;
}

function scanMathBlockLine(line: string, openMath: boolean): boolean {
  if (openMath) {
    return !line.endsWith('$$') || isEscapedMarkdownDelimiter(line, line.length - 2, 0);
  }
  return line.startsWith('$$') && !DISPLAY_MATH_BLOCK_RE.test(line);
}

function scanLastSafeMarkdownBoundary(
  content: string,
  previousState?: StreamingMarkdownScanState | null
): StreamingMarkdownScanState {
  if (previousState?.content === content) {
    return previousState;
  }

  let index = 0;
  let lastBoundary: number | null = null;
  // SAFETY: The surrounding shape or discriminator check establishes the MarkdownFenceState contract used below.
  let openFence = null as MarkdownFenceState | null;
  let openMath = false;
  if (previousState && content.startsWith(previousState.content)) {
    index = previousState.resumeIndex;
    lastBoundary = previousState.resumeLastBoundary;
    openFence = cloneFenceState(previousState.resumeOpenFence);
    openMath = previousState.resumeOpenMath;
  }

  let resumeIndex = 0;
  let resumeLastBoundary: number | null = null;
  // SAFETY: The surrounding shape or discriminator check establishes the MarkdownFenceState contract used below.
  let resumeOpenFence = null as MarkdownFenceState | null;
  let resumeOpenMath = false;

  while (index < content.length) {
    resumeIndex = index;
    resumeLastBoundary = lastBoundary;
    resumeOpenFence = cloneFenceState(openFence);
    resumeOpenMath = openMath;

    const nextBreak = content.indexOf('\n', index);
    const lineEnd = nextBreak === -1 ? content.length : nextBreak;
    const rawLine = content.slice(index, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const fenceMatch = line.match(MARKDOWN_FENCE_RE);
    const wasInsideFence = openFence !== null;

    if (!openFence && (openMath || line.startsWith('$$'))) {
      openMath = scanMathBlockLine(line, openMath);
    } else if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!openFence) {
        openFence = { char: marker[0]!, length: marker.length };
      } else if (marker[0] === openFence.char && marker.length >= openFence.length) {
        openFence = null;
      }
    }

    const nextIndex = nextBreak === -1 ? content.length : nextBreak + 1;
    const closedFence = wasInsideFence && openFence === null;
    if (closedFence && nextIndex < content.length) {
      lastBoundary = nextIndex;
    }
    if (!openFence && !openMath && line.trim().length === 0 && nextIndex < content.length) {
      lastBoundary = nextIndex;
    }

    index = nextIndex;
  }

  return {
    content,
    lastBoundary,
    safeBoundary: 0,
    openFence: cloneFenceState(openFence),
    openMath,
    resumeIndex,
    resumeLastBoundary,
    resumeOpenFence,
    resumeOpenMath,
  };
}

function getStreamingMarkdownSegments(
  content: string,
  previousState?: StreamingMarkdownScanState | null
): MarkdownRenderSegments {
  // Marked normalizes line endings before lexing, so its raw token offsets must
  // use the same text as the incremental boundary scanner.
  if (content.includes('\r')) content = content.replace(/\r\n?/g, '\n');
  const scanState = scanLastSafeMarkdownBoundary(content, previousState);
  const hasUnclosedFence = scanState.openFence !== null;
  if (scanState.lastBoundary === null) {
    return {
      stableContent: '',
      tailContent: content,
      scanState,
      hasUnclosedFence,
    };
  }

  let boundary = scanState.lastBoundary;
  const scanStart =
    previousState && content.startsWith(previousState.content) ? previousState.safeBoundary : 0;
  const unsettledContent = content.slice(scanStart);
  if (/^ {0,3}(?:[-+*]|\d+[.)])(?:\s|$)/m.test(unsettledContent)) {
    // Blank lines can separate items or paragraphs within one list. Only promote
    // whole blocks, otherwise the tail paints as a second list with a larger gap.
    let offset = scanStart;
    for (const token of marked.lexer(unsettledContent)) {
      const end = offset + token.raw.length;
      const pendingListMarker =
        token.type === 'list' &&
        !content.slice(end, boundary).trim() &&
        /^\d{1,9}[.)]?[ \t]*$/.test(content.slice(boundary));
      if (offset < boundary && ((end > boundary && token.type !== 'space') || pendingListMarker)) {
        boundary = offset;
        break;
      }
      offset = end;
    }
  }
  scanState.safeBoundary = boundary;
  const stableContent = content.slice(0, boundary).trimEnd();
  const tailContent = content.slice(boundary);
  if (!stableContent || !tailContent.trim()) {
    return {
      stableContent: '',
      tailContent: content,
      scanState,
      hasUnclosedFence,
    };
  }

  return {
    stableContent,
    tailContent,
    scanState,
    hasUnclosedFence,
  };
}

export function splitStreamingMarkdownContent(content: string): StreamingMarkdownSegments {
  const { stableContent, tailContent } = getStreamingMarkdownSegments(content);
  return { stableContent, tailContent };
}

function getMarkdownRenderSegments(
  content: string,
  cacheByContent: boolean,
  previousScanState?: StreamingMarkdownScanState | null
): MarkdownRenderSegments {
  if (cacheByContent) {
    return {
      stableContent: '',
      tailContent: content,
      scanState: null,
      hasUnclosedFence: false,
    };
  }

  return getStreamingMarkdownSegments(content, previousScanState);
}

function isEscapedMarkdownDelimiter(content: string, index: number, lineStart: number) {
  let backslashCount = 0;
  for (
    let previous = index - 1;
    previous >= lineStart && content[previous] === '\\';
    previous -= 1
  ) {
    backslashCount += 1;
  }
  return backslashCount % 2 === 1;
}

function hasInlineMathOpeningBoundary(source: string, index: number): boolean {
  // Include both UTF-16 code units when the preceding CJK character is supplementary.
  return (
    index === 0 || INLINE_MATH_OPEN_BOUNDARY_RE.test(source.slice(Math.max(0, index - 2), index))
  );
}

function isIncompleteInlineMath(source: string): boolean {
  const display = source.startsWith('$$');
  // A dollar amount is ambiguous until it contains math syntax. Keep ordinary
  // prices visible rather than hiding the rest of a sentence after "$5".
  if (!display && /^\$\d/.test(source) && !/[\\^_{}=+*]/.test(source)) return false;

  for (let index = display ? 2 : 1; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1;
    } else if (source[index] === '$') {
      // A display closer can arrive one dollar sign at a time.
      return display && index === source.length - 1;
    }
  }
  return true;
}

function renderIncompleteStreamingMarkdown(
  content: string,
  escapeRawHtml: boolean
): IncompleteStreamingMarkdown {
  let index = 0;
  let lineNumber = 0;
  let tableLines: Map<number, 'header' | 'row'> | undefined;
  let openFence: MarkdownFenceState | null = null;
  let openMath = false;
  let mathStart: number | null = null;
  let inlineStart: number | null = null;
  let htmlTagStart: number | null = null;
  let inlineDelimiterLength = 0;
  const linkLabelStarts: number[] = [];
  let linkDestinationStart: number | null = null;
  let linkParenthesisDepth = 0;

  while (index < content.length) {
    const nextBreak = content.indexOf('\n', index);
    const lineEnd = nextBreak === -1 ? content.length : nextBreak;
    const rawLine = content.slice(index, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const fenceMatch =
      inlineStart === null && linkDestinationStart === null ? line.match(MARKDOWN_FENCE_RE) : null;

    if (
      !openFence &&
      inlineStart === null &&
      linkDestinationStart === null &&
      (openMath || line.startsWith('$$'))
    ) {
      if (!openMath) mathStart = index;
      openMath = scanMathBlockLine(line, openMath);
      if (!openMath) mathStart = null;
    } else if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!openFence) {
        openFence = { char: marker[0]!, length: marker.length };
      } else if (marker[0] === openFence.char && marker.length >= openFence.length) {
        openFence = null;
      }
    } else if (!openFence) {
      let cursor = index;
      while (cursor < lineEnd) {
        const character = content[cursor]!;
        if (linkDestinationStart !== null) {
          if (isEscapedMarkdownDelimiter(content, cursor, index)) {
            cursor += 2;
            continue;
          }
          if (character === '(') {
            linkParenthesisDepth += 1;
          } else if (character === ')') {
            linkParenthesisDepth -= 1;
            if (linkParenthesisDepth === 0) linkDestinationStart = null;
          }
          cursor += 1;
          continue;
        }

        if (character === '`') {
          let runEnd = cursor + 1;
          while (runEnd < lineEnd && content[runEnd] === '`') runEnd += 1;
          const delimiterLength = runEnd - cursor;
          if (!isEscapedMarkdownDelimiter(content, cursor, index)) {
            if (inlineStart === null) {
              inlineStart = cursor;
              inlineDelimiterLength = delimiterLength;
            } else if (delimiterLength === inlineDelimiterLength) {
              inlineStart = null;
              inlineDelimiterLength = 0;
            }
          }
          cursor = runEnd;
          continue;
        }

        if (inlineStart === null && !isEscapedMarkdownDelimiter(content, cursor, index)) {
          if (character === '$') {
            // TeX brackets and backticks are not unfinished Markdown links or code.
            const math = INLINE_MATH_RE.exec(content.slice(cursor, lineEnd));
            if (math) {
              cursor += math[0].length;
              continue;
            }
            if (
              nextBreak === -1 &&
              (hasInlineMathOpeningBoundary(content, cursor) ||
                /[*~]/.test(content[cursor - 1]!)) &&
              isIncompleteInlineMath(content.slice(cursor, lineEnd))
            ) {
              mathStart = cursor;
              break;
            }
          }
          if (
            !escapeRawHtml &&
            character === '<' &&
            /^<\/?(?:[A-Za-z][\w:-]*(?:\s[^<>]*|\/)?)?$/.test(content.slice(cursor))
          ) {
            // A partial tag paints as prose until its closing angle bracket arrives.
            // Keep that temporary text out of layout, including standalone closing tags.
            htmlTagStart = cursor;
          } else if (character === '[') {
            linkLabelStarts.push(cursor);
          } else if (character === ']') {
            const labelStart = linkLabelStarts.pop();
            if (labelStart !== undefined && content[cursor + 1] === '(') {
              linkDestinationStart = labelStart;
              linkParenthesisDepth = 1;
              cursor += 2;
              continue;
            }
            if (labelStart !== undefined && cursor === content.length - 1) {
              linkLabelStarts.push(labelStart);
            }
          }
        }

        cursor += 1;
      }
    }

    // Inline syntax cannot cross into a table or continue past a completed row.
    const opener = linkLabelStarts[0] ?? linkDestinationStart ?? inlineStart ?? htmlTagStart;
    if (nextBreak !== -1 && (opener !== null || mathStart === index)) {
      tableLines ??= streamingTableLines(content);
      const tableLine = tableLines.get(lineNumber);
      if (tableLine) {
        inlineStart = null;
        linkDestinationStart = null;
        htmlTagStart = null;
        linkLabelStarts.length = 0;
        // A display formula can look like a table, but cannot start inside a body row.
        if (tableLine === 'row' && mathStart === index) {
          mathStart = null;
          openMath = false;
        }
      }
    }
    lineNumber += 1;
    index = nextBreak === -1 ? content.length : nextBreak + 1;
  }

  const hiddenStarts = [
    mathStart,
    inlineStart,
    htmlTagStart,
    linkDestinationStart,
    ...linkLabelStarts,
  ].filter((start): start is number => start !== null);
  let suppressedFenceSuffixStart: number | null = null;
  if (openFence) {
    const trailingLineStart = Math.max(content.lastIndexOf('\n') + 1, 0);
    const trailingLine = content.slice(trailingLineStart).trim();
    if (
      trailingLine.length > 0 &&
      trailingLine.length < openFence.length &&
      [...trailingLine].every((character) => character === openFence.char)
    ) {
      hiddenStarts.push(trailingLineStart);
      suppressedFenceSuffixStart = trailingLineStart;
    } else {
      // Code is literal. A marker inside it would also reach the copy payload, which comes first
      // in the HTML, so the replacement would miss the visible marker.
      return { content, marker: null, pendingText: null, hidePendingText: false };
    }
  }
  let pendingStart = hiddenStarts.length === 0 ? content.length : Math.min(...hiddenStarts);
  const visibleContent = content.slice(0, pendingStart);
  const blockSafeContent = hideIncompleteStreamingBlock(visibleContent);
  pendingStart = Math.min(pendingStart, blockSafeContent.length);
  // Only a trailing list marker may paint as pending text. A marker before
  // unclosed inline code must not reveal that code as plain text.
  const trailingOrderedListMarker = content.match(/(?:^|\r?\n)([ \t]{0,3}\d+[.)][ \t]*)$/);
  const visiblePendingStart = trailingOrderedListMarker
    ? trailingOrderedListMarker.index! +
      trailingOrderedListMarker[0].length -
      trailingOrderedListMarker[1]!.length
    : null;
  if (visiblePendingStart !== null) pendingStart = Math.min(pendingStart, visiblePendingStart);
  // An empty bullet paints an orphan marker and gives the preceding block list spacing. Hide
  // it until visible content arrives, so a hidden leading token cannot remove that space again.
  const trailingBulletMarker = blockSafeContent.match(/(?:^|\r?\n)([ \t]{0,3}[-+*][ \t]*)$/);
  if (trailingBulletMarker) {
    pendingStart = Math.min(
      pendingStart,
      trailingBulletMarker.index! + trailingBulletMarker[0].length - trailingBulletMarker[1]!.length
    );
  }
  // Nested and quoted markers are equally empty until content arrives. Painted, `Item\n    -`
  // becomes a setext heading, `> -` an empty item, and `>` an empty quotation. A rule is only
  // `---`: `--` after a blank line would paint as a paragraph first. Fenced code stays literal.
  const trailingContainerMarker =
    openFence || openMath
      ? null
      : blockSafeContent.match(/(?:^|\r?\n)([ \t]*(?:(?:>[ \t]*)+(?:[-+*][ \t]*)?|[-+*][ \t]*))$/);
  const trailingPartialRule =
    openFence || openMath
      ? null
      : blockSafeContent.match(/(?:^|\r?\n[ \t]*\r?\n)([ \t]{0,3}--[ \t]*)$/);
  for (const trailingMarker of [trailingContainerMarker, trailingPartialRule]) {
    if (!trailingMarker) continue;
    pendingStart = Math.min(
      pendingStart,
      trailingMarker.index! + trailingMarker[0].length - trailingMarker[1]!.length
    );
  }
  const pendingBullet =
    !!trailingBulletMarker || /[-+*][ \t]*$/.test(trailingContainerMarker?.[1] ?? '');
  const trailingPath = blockSafeContent.match(TRAILING_BARE_PATH_CANDIDATE_RE);
  if (trailingPath) {
    const candidateStart = trailingPath.index! + trailingPath[0].length - trailingPath[1]!.length;
    pendingStart = Math.min(pendingStart, candidateStart);
  }
  const trailingFile = blockSafeContent.match(TRAILING_BARE_FILE_CANDIDATE_RE);
  if (trailingFile) {
    const candidateStart = trailingFile.index! + trailingFile[0].length - trailingFile[1]!.length;
    pendingStart = Math.min(pendingStart, candidateStart);
  }
  const trailingUrl = blockSafeContent.match(TRAILING_BARE_URL_CANDIDATE_RE);
  if (trailingUrl && !hasCompletedBareUrlPunctuation(trailingUrl[1]!)) {
    const candidateStart = trailingUrl.index! + trailingUrl[0].length - trailingUrl[1]!.length;
    pendingStart = Math.min(pendingStart, candidateStart);
  }
  const trailingAngleUrl = blockSafeContent.match(TRAILING_ANGLE_URL_CANDIDATE_RE);
  if (trailingAngleUrl) {
    const candidateStart =
      trailingAngleUrl.index! + trailingAngleUrl[0].length - trailingAngleUrl[1]!.length;
    pendingStart = Math.min(pendingStart, candidateStart);
  }
  // Fenced code and display math are literal; their asterisks are not emphasis.
  const closeStrong = (visible: string) =>
    openFence || openMath ? visible : closeStreamingStrongEmphasis(visible);
  if (pendingStart >= content.length) {
    return {
      content: closeStrong(content),
      marker: null,
      pendingText: null,
      hidePendingText: false,
    };
  }

  if (pendingStart === htmlTagStart) {
    // Raw HTML can leave the marker at the segment root. Even a hidden inline
    // marker there changes trailing-block spacing, so omit the unfinished tag.
    return {
      content: closeStrong(content.slice(0, pendingStart)),
      marker: null,
      pendingText: null,
      hidePendingText: false,
    };
  }

  const marker = getStreamingMarkdownPendingMarker(content);
  const syntheticFenceCloser =
    openFence && suppressedFenceSuffixStart === pendingStart
      ? `${openFence.char.repeat(openFence.length)}\n\n`
      : '';

  return {
    content: `${closeStrong(content.slice(0, pendingStart))}${syntheticFenceCloser}${marker}`,
    marker,
    pendingText: content.slice(pendingStart),
    hidePendingText: pendingStart !== visiblePendingStart,
    pendingBullet,
    showIndicator:
      mathStart !== null ||
      inlineStart !== null ||
      linkDestinationStart !== null ||
      linkLabelStarts.length > 0 ||
      !!trailingPath ||
      !!trailingFile ||
      !!trailingUrl ||
      !!trailingAngleUrl,
  };
}

/**
 * An unclosed `**` paints as literal asterisks until its closer arrives, and the run then reflows
 * as bold. While text streams, close the last unmatched opener at the end of the visible text, or
 * hide it while it has nothing to embolden. Balanced text is returned unchanged.
 */
function closeStreamingStrongEmphasis(content: string): string {
  let paragraphStart = 0;
  for (const blankLine of content.matchAll(/\n[ \t]*\n/g)) {
    paragraphStart = blankLine.index + blankLine[0].length;
  }
  const openers: number[] = [];
  let codeDelimiterLength = 0;
  for (let index = paragraphStart; index < content.length;) {
    const character = content[index]!;
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character !== '`' && character !== '*') {
      index += 1;
      continue;
    }
    let runEnd = index + 1;
    while (content[runEnd] === character) runEnd += 1;
    const runLength = runEnd - index;
    if (character === '`') {
      if (codeDelimiterLength === 0) codeDelimiterLength = runLength;
      else if (runLength === codeDelimiterLength) codeDelimiterLength = 0;
    } else if (codeDelimiterLength === 0) {
      // Combined emphasis needs the full delimiter rules; leave it to the complete text.
      if (runLength > 2) return content;
      if (runLength === 2) {
        const canClose = index > 0 && !/\s/.test(content[index - 1]!);
        const canOpen = runEnd === content.length || !/\s/.test(content[runEnd]!);
        if (canClose && openers.length > 0) openers.pop();
        else if (canOpen) openers.push(index);
      }
    }
    index = runEnd;
  }
  const opener = openers.at(-1);
  if (opener === undefined) return content;

  const textEnd = content.trimEnd().length;
  // The closer can arrive one asterisk at a time; its first half is not text yet.
  const partialCloser = content[textEnd - 1] === '*' && content[textEnd - 2] !== '*';
  const strongEnd = content.slice(0, partialCloser ? textEnd - 1 : textEnd).trimEnd().length;
  if (strongEnd <= opener + 2) {
    // Nothing to embolden yet. Hide the opener, and a list or quote marker it would leave empty.
    const before = content.slice(0, opener);
    const lineStart = before.lastIndexOf('\n') + 1;
    return /^[ \t]*(?:(?:>[ \t]*)+|[-+*][ \t]+|\d{1,9}[.)][ \t]+)?$/.test(before.slice(lineStart))
      ? before.slice(0, lineStart)
      : before;
  }
  return `${content.slice(0, strongEnd)}**${content.slice(textEnd)}`;
}

function getStreamingMarkdownPendingMarker(content: string) {
  let longestSuffix = -1;
  let searchFrom = 0;
  while (searchFrom < content.length) {
    const markerIndex = content.indexOf(STREAMING_MARKDOWN_PENDING_MARKER, searchFrom);
    if (markerIndex < 0) break;
    let suffixLength = 0;
    const suffixStart = markerIndex + STREAMING_MARKDOWN_PENDING_MARKER.length;
    while (content[suffixStart + suffixLength] === 'X') suffixLength += 1;
    longestSuffix = Math.max(longestSuffix, suffixLength);
    searchFrom = suffixStart + suffixLength;
  }
  return `${STREAMING_MARKDOWN_PENDING_MARKER}${'X'.repeat(longestSuffix + 1)}`;
}

function hasCompletedBareUrlPunctuation(candidate: string) {
  const punctuationMatch = candidate.match(/^(.+?)([),.;!?])$/);
  if (!punctuationMatch) return false;

  const rawUrl = punctuationMatch[1]!;
  try {
    const url = new URL(rawUrl.startsWith('www.') ? `https://${rawUrl}` : rawUrl);
    return (
      url.hostname.length > 0 &&
      (punctuationMatch[2] !== '.' || url.hostname.includes('.') || url.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

const TABLE_DELIMITER_LINE_RE =
  /^[ \t>]*(?=[:|]|-+[ \t]*[:|])(?:\|[ \t]*)?:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*(?:[ \t]*\|)?[ \t]*$/gm;

function streamingTableLines(content: string) {
  const lines = new Map<number, 'header' | 'row'>();
  let lastDelimiter = -1;
  for (const match of content.matchAll(TABLE_DELIMITER_LINE_RE)) lastDelimiter = match.index;
  if (lastDelimiter < 0) return lines;

  // Keep one line of lookahead after the last possible opener or table delimiter.
  // Marked strips quote and list prefixes, but preserves line numbers inside them.
  const last = Math.max(
    lastDelimiter,
    content.lastIndexOf('<'),
    content.lastIndexOf('['),
    content.lastIndexOf('`'),
    content.lastIndexOf('$$')
  );
  const lineEnd = content.indexOf('\n', last);
  const end = lineEnd < 0 ? -1 : content.indexOf('\n', lineEnd + 1);
  function collect(tokens: Token[], line: number) {
    for (const token of tokens) {
      if (token.type === 'table') {
        for (let i = 0; i < token.rows.length + 2; i++) {
          lines.set(line + i, i < 2 ? 'header' : 'row');
        }
      } else if (token.type === 'list') collect(token.items, line);
      else if ((token.type === 'list_item' || token.type === 'blockquote') && token.tokens) {
        collect(token.tokens, line);
      }
      line += token.raw.split('\n').length - 1;
    }
  }
  collect(new marked.Lexer().blockTokens(end < 0 ? content : content.slice(0, end)), 0);
  return lines;
}

function deferStreamingTableLine(tokens: Token[], tight = false): void {
  // Only the last block in the last container can still be growing.
  const last = tokens.at(-1);
  if (!last) return;
  if (last.type === 'list') return deferStreamingTableLine(last.items);
  if ((last.type === 'list_item' || last.type === 'blockquote') && last.tokens) {
    return deferStreamingTableLine(last.tokens, last.type === 'list_item' && !last.loose);
  }
  if (last.type === 'table') {
    // Even a single character or a hidden pending marker reserves a full row.
    if (!/\n[ \t]*$/.test(last.raw)) last.rows.pop();
    return;
  }
  // A bare delimiter starts as a Setext underline. Keep the header as prose
  // until the next pipe disambiguates it or the line ends.
  if (last.type !== 'heading' || !/\n {0,3}-+[ \t]*$/.test(last.raw) || !last.tokens) return;
  const text = last.tokens.map((token) => (token.type === 'codespan' ? '`' : token.raw)).join('');
  if (splitStreamingTableRow(text.slice(text.lastIndexOf('\n') + 1)).length >= 2) {
    tokens[tokens.length - 1] = { ...last, type: tight ? 'text' : 'paragraph' };
  }
}

function hideIncompleteStreamingBlock(content: string) {
  const trailingHeading = content.match(/(?:^|\r?\n)([ \t]{0,3}#{1,6}[ \t]*)$/);
  if (trailingHeading) {
    return content.slice(
      0,
      (trailingHeading.index ?? 0) + trailingHeading[0].length - (trailingHeading[1]?.length ?? 0)
    );
  }

  const blockStartMatch = content.match(/(?:^|\r?\n\s*\r?\n)([^\r\n]*(?:\r?\n[^\r\n]*)?)$/);
  if (!blockStartMatch) return content;
  const block = blockStartMatch[1] ?? '';
  const lines = block.split(/\r?\n/);
  const header = lines[0]?.trim() ?? '';
  if (!header.startsWith('|')) return content;
  const headerCells = splitStreamingTableRow(header);

  const delimiter = lines[1]?.trim();
  const delimiterCells = delimiter?.startsWith('|') ? splitStreamingTableRow(delimiter) : [];
  const completeDelimiter =
    headerCells.length >= 2 &&
    delimiterCells.length === headerCells.length &&
    delimiterCells.every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell));
  if (completeDelimiter) return content;

  return content.slice(0, (blockStartMatch.index ?? 0) + blockStartMatch[0].length - block.length);
}

function splitStreamingTableRow(row: string) {
  const normalizedRow = row.trim();
  if (!normalizedRow.includes('|')) return [normalizedRow];
  const cells: string[] = [];
  let cell = '';
  const start = normalizedRow.startsWith('|') ? 1 : 0;
  for (let index = start; index < normalizedRow.length; index += 1) {
    const character = normalizedRow[index]!;
    if (character === '|' && !isEscapedTablePipe(normalizedRow, index)) {
      cells.push(cell);
      cell = '';
    } else {
      cell += character;
    }
  }
  if (cell || !normalizedRow.endsWith('|')) cells.push(cell);
  return cells;
}

function isEscapedTablePipe(row: string, pipeIndex: number) {
  let backslashes = 0;
  for (let index = pipeIndex - 1; index >= 0 && row[index] === '\\'; index -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

function isAppendOnlySafeMarkdown(content: string) {
  for (const line of content.split(/\r?\n/)) {
    if (!line) continue;
    if (/^\s/.test(line)) return false;
    if (/[\\`*_~<>[\]|$]/.test(line)) return false;
    if (/^(?:#{1,6}(?:\s|$)|>|[-+]\s|\d+[.)]\s|(?:=+|-+)\s*$)/.test(line)) return false;
  }
  return true;
}

function parseIncompleteStreamingMarkdown(content: string, options: ParseMarkdownOptions) {
  const prepared = renderIncompleteStreamingMarkdown(content, options.escapeHtml === true);
  const parsedHtml = deferTrailingBoldHeading(
    renderMarkdownHtml(prepared.content, {
      ...options,
      disableCache: true,
      unfinishedLine: !prepared.content.endsWith('\n') && !content.endsWith('\n'),
    })
  );
  if (!prepared.marker || prepared.pendingText === null) return parsedHtml;
  const html = keepOnlyVisibleMarker(parsedHtml, prepared.marker);

  if (prepared.hidePendingText && prepared.showIndicator) {
    // Keep the HTML identical while only hidden source grows, so each delta
    // preserves the indicator's DOM nodes and animation progress.
    // A hidden leading bullet still owns list spacing. Keep its dots marker-free
    // and use the eventual list gap before the token closes.
    const indicatorHtml = prepared.pendingBullet
      ? html.replace(
          `<p>${prepared.marker}</p>`,
          `<p class="streaming-markdown-pending-list">${prepared.marker}</p>`
        )
      : html;
    return indicatorHtml.replace(
      prepared.marker,
      '<span class="streaming-markdown-pending streaming-markdown-indicator" role="img" aria-label="Streaming content"><span aria-hidden="true"></span><span aria-hidden="true"></span><span aria-hidden="true"></span></span>'
    );
  }

  const blockHtml = prepared.hidePendingText
    ? hidePendingOnlyListItem(
        html.replace(
          `<p>${prepared.marker}</p>`,
          `<p class="streaming-markdown-pending-block">${prepared.marker}</p>`
        ),
        prepared.marker
      )
    : html;
  const pendingHtml = `<span class="streaming-markdown-pending${prepared.hidePendingText ? ' streaming-markdown-pending-hidden' : ''}"${prepared.hidePendingText ? ' aria-hidden="true"' : ''}>${escapeHtml(prepared.pendingText)}</span>`;
  // Dollar signs in pending TeX are literal, not String.replace substitutions.
  return blockHtml.replace(prepared.marker, () => pendingHtml);
}

// `**Lead.**` is a heading only if its paragraph ends there. Until something follows it, prose
// spacing keeps a bold lead-in from moving as the rest of its sentence arrives.
function deferTrailingBoldHeading(html: string) {
  const heading = '<p class="markdown-bold-heading">';
  const start = html.lastIndexOf(heading);
  if (start < 0) return html;
  const rest = html.slice(html.indexOf('</p>', start));
  if (rest.replace(/<\/\w+>|\s/g, '')) return html;
  return `${html.slice(0, start)}<p>${html.slice(start + heading.length)}`;
}

// Attributes can hold copies of the marker, such as a quotation's copy text. Pending markup there
// would break the tag and paint the attribute as prose. A link definition renders no text, so an
// attribute can even hold the only copy.
const SERIALIZED_TAG = /<[a-z](?:"[^"]*"|[^">])*>/gi;

function keepOnlyVisibleMarker(html: string, marker: string) {
  if (!html.includes(marker)) return html;
  const text = html.replace(SERIALIZED_TAG, (tag) => tag.replaceAll(marker, ''));
  // The marker ends the source, so its last occurrence in the text is the visible one.
  const visible = text.lastIndexOf(marker);
  if (visible <= 0) return text;
  return text.slice(0, visible).replaceAll(marker, '') + text.slice(visible);
}

// A list item holding only hidden pending text has no line box, but its marker still paints
// and overflows the item. Measured entrances then hold that overflow as height and release it
// on cleanup, clamping a bottom-followed transcript. Hide the item, and a list it would empty.
function hidePendingOnlyListItem(html: string, marker: string) {
  // The marker is alphanumeric, so it is safe inside these patterns.
  const content = `\\s*(?:${marker}|<p class="streaming-markdown-pending-block">${marker}</p>)\\s*</li>`;
  const hiddenItem = '<li class="streaming-markdown-pending-block">';
  const withItem = html.replace(new RegExp(`<li>(${content})`), `${hiddenItem}$1`);
  if (withItem === html) return html;
  return withItem.replace(
    new RegExp(
      `<(ul|ol)(?: class="[^"]*")?((?: start="\\d+")?)>(\\s*${hiddenItem}${content}\\s*</\\1>)`
    ),
    '<$1 class="streaming-markdown-pending-block"$2>$3'
  );
}

class StableMarkdownAppend {
  private content = '';
  private lastToken: Token | undefined;
  private contextual = false;

  private isContextual(tokens: ReturnType<typeof marked.lexer>): boolean {
    if (Object.keys(tokens.links).length > 0) return true;
    let contextual = false;
    void marked.walkTokens(tokens, (token) => {
      // Brackets inside code, math, and quote markers cannot open HTML across
      // blocks. Retain the fallback for HTML and unfinished tags in text leaves.
      if (
        token.type === 'html' ||
        (token.type === 'text' && !token.tokens?.length && /[<>]/.test(token.raw))
      ) {
        contextual = true;
      }
    });
    return contextual;
  }

  private remember(content: string) {
    const tokens = marked.lexer(content);
    this.content = content;
    this.lastToken = tokens.findLast((token) => token.type !== 'space');
    this.contextual = this.isContextual(tokens);
  }

  getDelta(previousContent: string, nextContent: string, previousContentWasSafe: boolean) {
    if (!previousContent || !nextContent.startsWith(previousContent)) {
      this.content = '';
      this.lastToken = undefined;
      this.contextual = false;
      return null;
    }

    const suffix = nextContent.slice(previousContent.length);
    if (!/^(?:\r?\n){2,}/.test(suffix)) return null;
    const delta = suffix.replace(/^(?:\r?\n)+/, '');
    if (!delta) return null;
    if (previousContentWasSafe && isAppendOnlySafeMarkdown(delta)) return delta;

    // Only the final block can merge across a blank-line append. Retain its token rather than
    // lexing the growing settled prefix twice. HTML and reference definitions remain contextual.
    if (this.content !== previousContent) this.remember(previousContent);
    if (this.contextual) return null;
    const deltaTokens = marked.lexer(delta);
    if (this.isContextual(deltaTokens)) {
      return null;
    }
    const previousToken = this.lastToken;
    const nextTokens = marked.lexer(`${previousToken?.raw.trimEnd() ?? ''}${suffix}`);
    const expected = [...(previousToken ? [previousToken] : []), ...deltaTokens].filter(
      (token) => token.type !== 'space'
    );
    const actual = nextTokens.filter((token) => token.type !== 'space');
    if (
      actual.length !== expected.length ||
      expected.some((token, index) => {
        const next = actual[index]!;
        return (
          token.type !== next.type ||
          token.raw.trimEnd() !== next.raw.trimEnd() ||
          (token.type === 'list' && next.type === 'list' && token.loose !== next.loose)
        );
      })
    ) {
      this.remember(nextContent);
      return null;
    }
    this.content = nextContent;
    this.lastToken = actual.at(-1);
    return delta;
  }
}

function parseMarkdown(content: string, options: ParseMarkdownOptions): string {
  if (!options.cacheByContent) {
    return renderMarkdownHtml(content, {
      directory: options.directory,
      disablePathLinkify: options.disablePathLinkify,
      disableCodeHighlighting: options.disableCodeHighlighting,
      disableCache: true,
      allowMermaidHydration: options.allowMermaidHydration,
      escapeHtml: options.escapeHtml,
    });
  }

  const cacheKey = getRenderedMarkdownCacheKey(content, options);
  const cached = getCachedValue(renderedMarkdownCache, cacheKey);
  if (cached !== undefined) return cached;

  const html = renderMarkdownHtml(content, {
    directory: options.directory,
    disablePathLinkify: options.disablePathLinkify,
    disableCodeHighlighting: options.disableCodeHighlighting,
    allowMermaidHydration: options.allowMermaidHydration,
    escapeHtml: options.escapeHtml,
  });
  setCachedValue(renderedMarkdownCache, cacheKey, html);
  return html;
}

export function __parseMarkdownForTests(
  content: string,
  options: {
    cacheByContent: boolean;
    disablePathLinkify?: boolean;
    disableCodeHighlighting?: boolean;
    allowMermaidHydration?: boolean;
    escapeHtml?: boolean;
  }
): string {
  return parseMarkdown(content, options);
}

export function __resetMarkdownCachesForTests() {
  resetMarkdownCaches();
  mermaidSvgCache.clear();
  mermaidHydrationGeneration += 1;
}

export function getMarkdownCacheStatsForTests() {
  return markdownCacheStats();
}

function linkifyPaths(fragment: DocumentFragment) {
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!(node instanceof Text) || !FILE_PATH_CANDIDATE_RE.test(node.data)) continue;
    const parent = node.parentElement;
    if (
      !parent ||
      parent.closest(
        'a, button, code, pre, svg, .katex, .interactive-result-code-block, .mermaid-diagram, .markdown-task-checkbox, .markdown-inline-slot'
      )
    ) {
      continue;
    }
    textNodes.push(node);
  }

  for (const node of textNodes) {
    const replacement = document.createDocumentFragment();
    const anchors: HTMLAnchorElement[] = [];
    let offset = 0;
    FILE_PATH_RE.lastIndex = 0;

    for (let match = FILE_PATH_RE.exec(node.data); match; match = FILE_PATH_RE.exec(node.data)) {
      const openingTick = match[1] || '';
      const path = match[2]!;
      const closingTick = match[3] || '';
      if (!isLikelyFilePathReference(path, true)) continue;
      const link = buildFileLink(path);
      if (!link) continue;

      const matchedPath = `${openingTick}${path}${closingTick}`;
      const pathStart = match.index + match[0].indexOf(matchedPath);
      replacement.append(node.data.slice(offset, pathStart));

      const anchor = document.createElement('a');
      anchor.href = link.href;
      anchor.className = 'file-path-link';
      anchor.dataset.file = link.payload;
      anchor.title = link.title;
      anchor.textContent = link.label;
      replacement.append(anchor);
      anchors.push(anchor);

      offset = pathStart + matchedPath.length;
    }

    if (anchors.length === 0) continue;
    replacement.append(node.data.slice(offset));
    node.replaceWith(replacement);
    // Sanitize in place so path truncation can see an enclosing table.
    for (const anchor of anchors) sanitizeAnchorHref(anchor);
  }
}

// Automatic table layout gives each column its minimum width, then shares the rest in proportion
// to content length. Columns of short values stay on one line, so `+18 -24` or `22.22.2` is never
// split to make room for a prose column.
const MAX_NOWRAP_TABLE_CELL_LENGTH = 12;
// After a path, member, or URL separator that is followed by more of the same token.
const TABLE_TOKEN_BREAK = /(?<=[/\\._:])(?=[^/\\._:\s])/;

function cellTextLength(cell: Element): number {
  return (cell.textContent ?? '').replace(/\s+/g, ' ').trim().length;
}

function markTableColumnWrapping(table: HTMLTableElement) {
  const columns: Element[][] = [];
  for (const row of Array.from(table.querySelectorAll('tbody tr'))) {
    Array.from(row.children).forEach((cell, index) => (columns[index] ??= []).push(cell));
  }
  for (const cells of columns) {
    const longest = Math.max(...cells.map(cellTextLength));
    if (longest === 0 || longest > MAX_NOWRAP_TABLE_CELL_LENGTH) continue;
    for (const cell of cells) cell.classList.add('markdown-table-nowrap');
  }
}

// Paths, identifiers, and URLs wrap after separators before breaking inside a segment.
function addTablePathBreaks(table: HTMLTableElement) {
  const walker = document.createTreeWalker(table, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node instanceof Text && node.parentElement?.closest('a, code')) nodes.push(node);
  }
  for (const node of nodes) {
    const segments = node.data.split(TABLE_TOKEN_BREAK);
    if (segments.length < 2) continue;
    const replacement = document.createDocumentFragment();
    segments.forEach((segment, index) => {
      if (index > 0) replacement.append(document.createElement('wbr'));
      replacement.append(segment);
    });
    node.replaceWith(replacement);
  }
}

// A streaming table is replaced on every rendered row and again when it settles. Tables are only
// appended while a response streams, so document order identifies the same table across updates.
function captureTableScroll(root: HTMLElement | undefined): Map<number, number> | null {
  if (!root) return null;
  let positions: Map<number, number> | null = null;
  root.querySelectorAll<HTMLElement>('.markdown-table-scroll').forEach((wrapper, index) => {
    if (wrapper.scrollLeft > 0) (positions ??= new Map()).set(index, wrapper.scrollLeft);
  });
  return positions;
}

function restoreTableScroll(root: HTMLElement | undefined, positions: Map<number, number>) {
  const wrappers = root?.querySelectorAll<HTMLElement>('.markdown-table-scroll');
  if (!wrappers) return;
  for (const [index, scrollLeft] of positions) {
    const wrapper = wrappers[index];
    if (wrapper && wrapper.scrollLeft !== scrollLeft) wrapper.scrollLeft = scrollLeft;
  }
}

function prepareMarkdownTables(root: HTMLElement) {
  for (const table of Array.from(root.querySelectorAll('table'))) {
    if (table.parentElement?.classList.contains('markdown-table-scroll')) continue;
    markTableColumnWrapping(table);
    addTablePathBreaks(table);
    const wrapper = document.createElement('div');
    wrapper.className = 'markdown-table-scroll';
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
}

function applyCodeBlockCopyIcons(root: HTMLDivElement | undefined) {
  if (!root) return;
  const buttons = root.querySelectorAll<HTMLButtonElement>('button[data-copy]');
  for (const button of buttons) {
    button.replaceChildren(createUiIconElement(copyIcon, { width: 14, height: 14 }));
    if (button.dataset.copyText) {
      button.dataset.copyText = encodeCopyPayload(
        sanitizeCopyText(decodeCopyPayload(button.dataset.copyText))
      );
    }
  }
}

function getMarkdownHydrationFlags(html: string): MarkdownHydrationFlags {
  return {
    copyButtons: html.includes('data-copy'),
    mermaid: html.includes('data-mermaid-source'),
    remoteImages: html.includes('data-remote-image'),
    localImages: html.includes('data-local-image'),
  };
}

let mermaidRenderSequence = 0;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let mermaidHydrationGeneration = 0;
const mermaidSvgCache = new Map<string, string>();

function readMermaidThemeColor(styles: CSSStyleDeclaration, name: string, fallback: string) {
  return styles.getPropertyValue(name).trim() || fallback;
}

function mermaidRgb(value: string, fallback: [number, number, number]) {
  return parseThemeColor(value) ?? fallback;
}

function mermaidRgbString(color: [number, number, number]) {
  return `rgb(${color[0]}, ${color[1]}, ${color[2]})`;
}

export function getMermaidThemeConfigForTests(
  body: HTMLElement = document.body,
  styles: CSSStyleDeclaration = getComputedStyle(body)
): MermaidConfig {
  const dark =
    body.classList.contains('vscode-dark') || body.classList.contains('vscode-high-contrast');
  const background = readMermaidThemeColor(
    styles,
    '--vscode-editor-background',
    dark ? '#1e1e1e' : '#ffffff'
  );
  const foreground = readMermaidThemeColor(
    styles,
    '--vscode-editor-foreground',
    dark ? '#d4d4d4' : '#333333'
  );
  const border = readMermaidThemeColor(
    styles,
    '--vscode-widget-border',
    dark ? '#6b6b6b' : '#8c8c8c'
  );
  const accent = readMermaidThemeColor(
    styles,
    '--vscode-focusBorder',
    dark ? '#3794ff' : '#007acc'
  );
  const backgroundRgb = mermaidRgb(background, dark ? [30, 30, 30] : [255, 255, 255]);
  const foregroundRgb = mermaidRgb(foreground, dark ? [212, 212, 212] : [51, 51, 51]);
  const accentRgb = mermaidRgb(accent, dark ? [55, 148, 255] : [0, 122, 204]);
  const primaryFill = mermaidRgbString(mixRgb(foregroundRgb, backgroundRgb, dark ? 0.13 : 0.06));
  const secondaryFill = mermaidRgbString(mixRgb(foregroundRgb, backgroundRgb, dark ? 0.18 : 0.1));
  const tertiaryFill = mermaidRgbString(mixRgb(foregroundRgb, backgroundRgb, dark ? 0.08 : 0.03));
  const accentFill = mermaidRgbString(mixRgb(accentRgb, backgroundRgb, dark ? 0.18 : 0.1));
  const line = mermaidRgbString(mixRgb(foregroundRgb, backgroundRgb, dark ? 0.78 : 0.68));

  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'base',
    darkMode: dark,
    themeVariables: {
      background,
      mainBkg: primaryFill,
      primaryColor: primaryFill,
      primaryTextColor: foreground,
      primaryBorderColor: border,
      secondaryColor: secondaryFill,
      secondaryTextColor: foreground,
      secondaryBorderColor: border,
      tertiaryColor: tertiaryFill,
      tertiaryTextColor: foreground,
      tertiaryBorderColor: border,
      lineColor: line,
      textColor: foreground,
      labelTextColor: foreground,
      nodeBorder: border,
      clusterBkg: tertiaryFill,
      clusterBorder: border,
      edgeLabelBackground: background,
      noteBkgColor: accentFill,
      noteTextColor: foreground,
      noteBorderColor: border,
      actorBkg: primaryFill,
      actorBorder: border,
      actorTextColor: foreground,
      actorLineColor: line,
      signalColor: line,
      signalTextColor: foreground,
      activationBkgColor: accentFill,
      activationBorderColor: accent,
      sequenceNumberColor: foreground,
      labelBackground: background,
      loopTextColor: foreground,
      altBackground: tertiaryFill,
      sectionBkgColor: primaryFill,
      sectionBkgColor2: secondaryFill,
      taskBkgColor: primaryFill,
      taskTextColor: foreground,
      taskBorderColor: border,
      gridColor: line,
      todayLineColor: accent,
      classText: foreground,
      fillType0: primaryFill,
      fillType1: secondaryFill,
      fillType2: tertiaryFill,
      fillType3: accentFill,
      fillType4: primaryFill,
      fillType5: secondaryFill,
      fillType6: tertiaryFill,
      fillType7: accentFill,
    },
  };
}

function enqueueMermaidRender<T>(run: () => Promise<T>): Promise<T> {
  const result = mermaidRenderQueue.then(run, run);
  mermaidRenderQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function getCachedMermaidSvg(key: string) {
  const svg = mermaidSvgCache.get(key);
  if (svg === undefined) return undefined;
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, svg);
  return svg;
}

function cacheMermaidSvg(key: string, svg: string) {
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, svg);
  while (mermaidSvgCache.size > MERMAID_SVG_CACHE_LIMIT) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (oldest === undefined) break;
    mermaidSvgCache.delete(oldest);
  }
}

async function waitForMermaidLayoutReady() {
  const fonts = document.fonts?.ready;
  if (fonts !== undefined) {
    await Promise.race([fonts, new Promise<void>((resolve) => setTimeout(resolve, 500))]);
  }
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  );
}

export async function renderMermaidWithColdRetryForTests(
  mermaid: Mermaid,
  source: string,
  config: MermaidConfig
) {
  await waitForMermaidLayoutReady();
  mermaid.initialize(config);
  try {
    return await mermaid.render(`varro-mermaid-${++mermaidRenderSequence}`, source);
  } catch (firstError) {
    mermaid.initialize(config);
    try {
      await mermaid.parse(source);
    } catch {
      throw firstError;
    }
    await waitForMermaidLayoutReady();
    mermaid.initialize(config);
    return mermaid.render(`varro-mermaid-${++mermaidRenderSequence}`, source);
  }
}

function showMermaidFailure(diagram: HTMLElement, message: string) {
  const status = diagram.querySelector<HTMLElement>('.mermaid-diagram-status');
  if (status) status.textContent = message;
  diagram.querySelector<HTMLElement>('.mermaid-diagram-fallback')?.removeAttribute('hidden');
  diagram.dataset.mermaidHydrated = 'error';
}

function sanitizeMermaidSvg(svg: string) {
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: ['script', 'foreignObject', 'iframe'],
  });
}

function createSanitizedMermaidFragment(svg: string) {
  return (
    DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ['script', 'foreignObject', 'iframe'],
      RETURN_DOM_FRAGMENT: true,
    }) ?? document.createDocumentFragment()
  );
}

function mountMermaidSvg(diagram: HTMLElement, svg: string) {
  const toolbar = document.createElement('div');
  toolbar.className = 'mermaid-diagram-toolbar';
  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.dataset.mermaidCopy = '';
  copyButton.setAttribute('aria-label', 'Copy Mermaid source');
  copyButton.title = 'Copy Mermaid source';
  copyButton.replaceChildren(createUiIconElement(copyIcon, { width: 14, height: 14 }));
  const expandButton = document.createElement('button');
  expandButton.type = 'button';
  expandButton.dataset.mermaidExpand = '';
  expandButton.setAttribute('aria-label', 'Expand diagram');
  expandButton.title = 'Expand diagram';
  expandButton.replaceChildren(createUiIconElement(expandIcon, { width: 14, height: 14 }));
  toolbar.append(copyButton, expandButton);
  const output = document.createElement('div');
  output.className = 'mermaid-diagram-output';
  output.replaceChildren(createSanitizedMermaidFragment(svg));
  diagram.prepend(output);
  diagram.prepend(toolbar);
  diagram.querySelector('.mermaid-diagram-status')?.remove();
  diagram.dataset.mermaidHydrated = 'complete';
}

export function resetMermaidDiagramsForThemeForTests(root: HTMLElement | undefined) {
  if (!root) return;
  mermaidHydrationGeneration += 1;
  for (const diagram of root.querySelectorAll<HTMLElement>(
    '.mermaid-diagram[data-mermaid-source]'
  )) {
    diagram.querySelector('.mermaid-diagram-toolbar')?.remove();
    diagram.querySelector('.mermaid-diagram-output')?.remove();
    diagram.querySelector('.mermaid-diagram-status')?.remove();
    const status = document.createElement('div');
    status.className = 'mermaid-diagram-status';
    const label = document.createElement('span');
    label.textContent = 'Rendering diagram...';
    status.append(label);
    diagram.prepend(status);
    diagram.querySelector<HTMLElement>('.mermaid-diagram-fallback')?.setAttribute('hidden', '');
    delete diagram.dataset.mermaidHydrated;
  }
}

export async function hydrateMermaidDiagramsForTests(root: HTMLDivElement | undefined) {
  if (!root) return;
  const hydrationGeneration = mermaidHydrationGeneration;

  const diagrams = Array.from(
    root.querySelectorAll<HTMLElement>(
      '.mermaid-diagram[data-mermaid-source]:not([data-mermaid-hydrated])'
    )
  );
  if (diagrams.length === 0) return;

  const pending: Array<{
    diagram: HTMLElement;
    source: string;
    config: MermaidConfig;
    cacheKey: string;
  }> = [];
  for (const diagram of diagrams) {
    const source = decodeCopyPayload(diagram.dataset.mermaidSource || '');
    if (source.length > MAX_MERMAID_SOURCE_LENGTH) {
      showMermaidFailure(diagram, 'Diagram source is too large. Showing Mermaid source.');
      continue;
    }
    const config = getMermaidThemeConfigForTests();
    const cacheKey = `${JSON.stringify(config)}\u0000${source}`;
    const cached = getCachedMermaidSvg(cacheKey);
    if (cached !== undefined) {
      mountMermaidSvg(diagram, cached);
    } else {
      pending.push({ diagram, source, config, cacheKey });
    }
  }
  if (pending.length === 0) return;

  let mermaid: Mermaid;
  try {
    ({ default: mermaid } = await import('mermaid'));
  } catch {
    if (hydrationGeneration !== mermaidHydrationGeneration) return;
    for (const { diagram } of pending) {
      showMermaidFailure(diagram, 'Could not load diagram renderer. Showing Mermaid source.');
    }
    return;
  }
  for (const { diagram, source, config, cacheKey } of pending) {
    if (
      hydrationGeneration !== mermaidHydrationGeneration ||
      !diagram.isConnected ||
      diagram.dataset.mermaidHydrated
    ) {
      continue;
    }
    diagram.dataset.mermaidHydrated = 'loading';

    try {
      const sanitized = await enqueueMermaidRender(async () => {
        const cached = getCachedMermaidSvg(cacheKey);
        if (cached !== undefined) return cached;
        const { svg } = await renderMermaidWithColdRetryForTests(mermaid, source, config);
        const clean = sanitizeMermaidSvg(svg);
        cacheMermaidSvg(cacheKey, clean);
        return clean;
      });
      if (hydrationGeneration !== mermaidHydrationGeneration || !diagram.isConnected) continue;
      mountMermaidSvg(diagram, sanitized);
    } catch {
      if (hydrationGeneration !== mermaidHydrationGeneration || !diagram.isConnected) continue;
      showMermaidFailure(diagram, 'Could not render diagram. Showing Mermaid source.');
    }
  }
}

function hydrateRenderedMarkdown(root: HTMLDivElement | undefined, flags: MarkdownHydrationFlags) {
  if (flags.copyButtons) applyCodeBlockCopyIcons(root);
  if (flags.mermaid) void hydrateMermaidDiagramsForTests(root);
}

export function MarkdownRenderer(props: MarkdownProps) {
  const sessionDirectory = createMemo(() => {
    const sessionID = props.sessionID ?? state.activeSessionId;
    return props.directory || state.sessions.find((entry) => entry.id === sessionID)?.directory;
  });
  function openFileReference(payload: FileReference) {
    const sessionID = props.sessionID ?? state.activeSessionId;
    return openPathWithResult({
      ...payload,
      kind: 'file',
      exact: true,
      sessionID: sessionID ?? undefined,
      directory: sessionDirectory(),
    });
  }
  // oxlint-disable-next-line no-unassigned-vars
  let ref: HTMLDivElement | undefined;
  // oxlint-disable-next-line no-unassigned-vars
  let stableRef: HTMLDivElement | undefined;
  // oxlint-disable-next-line no-unassigned-vars
  let tailRef: HTMLDivElement | undefined;

  const lw = () => props.lightweight ?? false;
  const [mermaidPreview, setMermaidPreview] = createSignal<{ svg: string } | null>(null);

  function closeMermaidPreview() {
    if (!untrack(mermaidPreview)) return;
    setMermaidPreview(null);
    postMessage({ type: 'vscode/mermaid-preview', payload: { open: false } });
  }

  createEffect(
    () => ({ content: props.content || '', scope: getSessionReferenceLookupScope() }),
    ({ content, scope }) => lookupSessionReferences(content, scope)
  );

  let pendingContent: string | null = null;
  let rafId: number | null = null;
  const stableHighlights = new CodeHighlightBinding();
  const tailHighlights = new CodeHighlightBinding();
  // The first render is synchronous so a mounted row paints its content immediately. These are
  // baselines, not live values: the update effect below tracks every input read here and
  // re-renders against them.
  const initial = untrack(() => {
    const cacheByContent = !!props.cacheByContent && !props.forceStreaming;
    const content = props.content || '';
    const segments = getMarkdownRenderSegments(content, cacheByContent);
    const lightweight = lw();
    const disablePathLinkify = !!props.disablePathLinkify;
    const shouldEscapeHtml = !!props.escapeHtml;
    const directory = sessionDirectory();
    const stableHtml = segments.stableContent
      ? parseMarkdown(segments.stableContent, {
          cacheByContent: false,
          directory,
          disablePathLinkify,
          disableCodeHighlighting: lightweight,
          allowMermaidHydration: lightweight,
          escapeHtml: shouldEscapeHtml,
        })
      : '';
    const tailParseOptions = {
      cacheByContent: segments.stableContent.length === 0 && cacheByContent,
      directory,
      disablePathLinkify,
      disableCodeHighlighting: segments.hasUnclosedFence || lightweight,
      allowMermaidHydration: lightweight && !segments.hasUnclosedFence,
      escapeHtml: shouldEscapeHtml,
    };
    return {
      cacheByContent,
      segments,
      lightweight,
      disablePathLinkify,
      escapeHtml: shouldEscapeHtml,
      workspacePath: state.editorContext.workspacePath || '',
      directory,
      sessionContextKey: getSessionReferenceContextKey(content),
      stableHtml,
      tailHtml: cacheByContent
        ? parseMarkdown(segments.tailContent, tailParseOptions)
        : parseIncompleteStreamingMarkdown(segments.tailContent, tailParseOptions),
    };
  });
  const initialSegments = initial.segments;
  let lastAppliedScanState = initialSegments.scanState;
  let lastAppliedCacheByContent = initial.cacheByContent;
  let lastAppliedLightweight = initial.lightweight;
  let lastAppliedDisablePathLinkify = initial.disablePathLinkify;
  let lastAppliedEscapeHtml = initial.escapeHtml;
  let lastAppliedWorkspacePath = initial.workspacePath;
  let lastAppliedDirectory = initial.directory;
  let lastAppliedSessionContextKey = initial.sessionContextKey;
  let lastAppliedStableContent = initialSegments.stableContent;
  let lastAppliedTailContent = initialSegments.tailContent;
  let lastAppliedStableHtml = initial.stableHtml;
  let lastAppliedTailHtml = initial.tailHtml;
  let lastAppliedStableHydrationFlags = getMarkdownHydrationFlags(lastAppliedStableHtml);
  let lastAppliedTailHydrationFlags = getMarkdownHydrationFlags(lastAppliedTailHtml);
  let lastAppliedStableContentWasAppendOnlySafe = isAppendOnlySafeMarkdown(
    initialSegments.stableContent
  );
  const inlineSlotDisposers = new Map<HTMLElement, () => void>();
  const remoteImageDisposers = new Map<HTMLElement, () => void>();
  const linkTooltips = new Map<
    HTMLAnchorElement,
    {
      content: () => string;
      setContent: (content: string) => void;
      redundant: () => boolean;
      dispose: () => void;
    }
  >();
  const [linkTooltipAnchors, setLinkTooltipAnchors] = createSignal<HTMLAnchorElement[]>([]);
  const [markdownIslands, setMarkdownIslands] = createSignal<
    { host: HTMLElement; render: () => JSX.Element }[]
  >([]);
  let disposed = false;

  function mountMarkdownIsland(content: () => JSX.Element, host: HTMLElement) {
    const island = { host, render: content };
    setMarkdownIslands((islands) => [...islands, island]);
    return () => {
      // Final teardown disposes the island list with the renderer.
      if (!disposed) setMarkdownIslands((islands) => islands.filter((item) => item !== island));
    };
  }

  function disposeLinkTooltips(root?: HTMLElement) {
    for (const anchor of linkTooltips.keys()) {
      if (root && !root.contains(anchor)) continue;
      linkTooltips.get(anchor)?.dispose();
      linkTooltips.delete(anchor);
    }
    if (!disposed)
      setLinkTooltipAnchors((anchors) => anchors.filter((anchor) => linkTooltips.has(anchor)));
  }

  function hydrateLinkTooltip(anchor: HTMLAnchorElement) {
    if (linkTooltips.has(anchor)) return;
    const href = anchor.getAttribute('href');
    const content =
      anchor.dataset.external === 'true' && href && anchor.textContent?.trim() !== href
        ? href
        : anchor.getAttribute('title');
    if (!content) return;
    anchor.removeAttribute('title');
    const [tooltipContent, setContent] = createSignal(content);
    const [redundant, setRedundant] = createSignal(false);
    let dispose = () => {};
    if (anchor.classList.contains('file-path-link')) {
      // Measure on hover, before the tooltip delay ends, instead of laying out every link.
      const measure = () => setRedundant(isFileLinkHintRedundant(anchor, tooltipContent()));
      anchor.addEventListener('mouseenter', measure);
      anchor.addEventListener('focusin', measure);
      dispose = () => {
        anchor.removeEventListener('mouseenter', measure);
        anchor.removeEventListener('focusin', measure);
      };
    }
    linkTooltips.set(anchor, { content: tooltipContent, setContent, redundant, dispose });
    setLinkTooltipAnchors((anchors) => [...anchors, anchor]);
  }

  function hydrateLinkTooltips(root: HTMLDivElement | undefined) {
    if (!root) return;
    for (const anchor of root.querySelectorAll<HTMLAnchorElement>(
      'a[title], a[data-external="true"]'
    )) {
      hydrateLinkTooltip(anchor);
    }
  }

  const citationLinks = new MarkdownCitationLinks(hydrateLinkTooltip);

  function disposeInlineSlots(root?: HTMLElement) {
    for (const [element, dispose] of inlineSlotDisposers) {
      if (root && !root.contains(element)) continue;
      const marker = element.dataset.markdownInlineSlot;
      dispose();
      inlineSlotDisposers.delete(element);
      if (marker && element.isConnected) element.replaceWith(document.createTextNode(marker));
    }
  }

  function disposeRemoteImages(root?: HTMLElement) {
    for (const [element, dispose] of remoteImageDisposers) {
      if (root && !root.contains(element)) continue;
      dispose();
      remoteImageDisposers.delete(element);
    }
  }

  function hydrateRemoteImages(root?: HTMLElement) {
    if (!root || disposed) return;
    for (const element of root.querySelectorAll<HTMLElement>('[data-remote-image]')) {
      if (remoteImageDisposers.has(element)) continue;
      const source = decodeCopyPayload(element.dataset.remoteImage ?? '');
      if (!parseRemoteImageUrl(source)) continue;
      const alt = element.getAttribute('alt') ?? '';
      element.replaceChildren();
      remoteImageDisposers.set(
        element,
        mountMarkdownIsland(
          () => <RemoteMarkdownImage source={source} alt={alt} onLoadAll={loadAllRemoteImages} />,
          element
        )
      );
    }
  }

  function hydrateLocalImages(root?: HTMLElement) {
    if (!root || disposed) return;
    for (const element of root.querySelectorAll<HTMLElement>('[data-local-image]')) {
      if (remoteImageDisposers.has(element)) continue;
      const source = decodeCopyPayload(element.dataset.localImage ?? '');
      if (!parseLocalImagePath(source)) continue;
      const alt = element.getAttribute('alt') ?? '';
      element.replaceChildren();
      remoteImageDisposers.set(
        element,
        mountMarkdownIsland(
          () => (
            <LocalMarkdownImage
              source={source}
              alt={alt}
              directory={sessionDirectory() || state.editorContext.workspacePath || undefined}
              sessionID={(props.sessionID ?? state.activeSessionId) || undefined}
              onUnavailable={() => hideUnavailableLocalImage(element)}
            />
          ),
          element
        )
      );
    }
  }

  function loadAllRemoteImages() {
    const response = ref?.closest('[data-msg-id]') ?? ref;
    for (const button of response?.querySelectorAll<HTMLButtonElement>(
      'button[data-remote-image-load]'
    ) ?? []) {
      button.click();
    }
  }

  function hydrateInlineSlots(root?: HTMLElement) {
    if (disposed || !root) return;
    disposeInlineSlots(root);

    const slots = props.inlineSlots;
    if (!slots?.length) return;
    const slotByMarker = new Map(slots.map((slot) => [slot.marker, slot]));
    const markers = [...slotByMarker.keys()]
      .filter((marker) => marker.length > 0)
      .toSorted((a, b) => b.length - a.length);
    if (markers.length === 0) return;

    for (const anchor of root.querySelectorAll<HTMLAnchorElement>('a:not([href])')) {
      anchor.replaceWith(document.createTextNode(anchor.textContent || ''));
    }
    root.normalize();

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!(node instanceof Text)) continue;
      const textNode = node;
      const parent = textNode.parentElement;
      if (
        !parent ||
        parent.closest('a, button, code, [data-markdown-inline-slot], [data-remote-image]')
      )
        continue;
      if (markers.some((marker) => textNode.data.includes(marker))) textNodes.push(textNode);
    }

    for (const textNode of textNodes) {
      const fragment = document.createDocumentFragment();
      let offset = 0;
      while (offset < textNode.data.length) {
        let nextMarker: string | null = null;
        let nextIndex = -1;
        for (const marker of markers) {
          const index = textNode.data.indexOf(marker, offset);
          if (index < 0 || (nextIndex >= 0 && index >= nextIndex)) continue;
          nextMarker = marker;
          nextIndex = index;
        }
        if (!nextMarker) {
          fragment.append(textNode.data.slice(offset));
          break;
        }
        if (nextIndex > offset) fragment.append(textNode.data.slice(offset, nextIndex));

        const host = document.createElement('span');
        host.className = 'markdown-inline-slot';
        host.dataset.markdownInlineSlot = nextMarker;
        fragment.append(host);
        const slot = slotByMarker.get(nextMarker)!;
        inlineSlotDisposers.set(host, mountMarkdownIsland(slot.render, host));
        offset = nextIndex + nextMarker.length;
      }
      textNode.replaceWith(fragment);
    }
  }

  function hydrateMarkdownRoot(root: HTMLDivElement | undefined, flags: MarkdownHydrationFlags) {
    if (disposed) return;
    hydrateRenderedMarkdown(root, flags);
    if (flags.remoteImages) hydrateRemoteImages(root);
    if (flags.localImages) hydrateLocalImages(root);
    citationLinks.hydrate(
      root,
      {
        directory: sessionDirectory() || state.editorContext.workspacePath || undefined,
        sessionID: (props.sessionID ?? state.activeSessionId) || undefined,
      },
      !props.disablePathLinkify
    );
    hydrateInlineSlots(root);
    hydrateLinkTooltips(root);
  }

  const [stableHtml, setStableHtml] = createSignal(lastAppliedStableHtml);
  const [tailHtml, setTailHtml] = createSignal(lastAppliedTailHtml);

  // Keep cross-segment spacing local. Looking through the tail with :has() makes
  // older Chromium invalidate unrelated transcript content on each append.
  createEffect(tailHtml, () => {
    const firstTailBlock = tailRef?.firstElementChild;
    const tag = firstTailBlock?.classList.contains('streaming-markdown-pending-block')
      ? ''
      : firstTailBlock?.classList.contains('streaming-markdown-pending-list')
        ? 'ul'
        : (firstTailBlock?.localName ?? '');
    if (stableRef && stableRef.dataset.markdownTailTag !== tag) {
      stableRef.dataset.markdownTailTag = tag;
    }
  });

  const stableMarkdownAppend = new StableMarkdownAppend();

  function flushPending() {
    rafId = null;
    if (pendingContent !== null) {
      const content = pendingContent;
      pendingContent = null;
      const isLightweight = lw();
      // Compact link labels determine wrapping, so off-core rendering must preserve them.
      const disablePathLinkify = !!props.disablePathLinkify;
      const escapeRawHtml = !!props.escapeHtml;
      // Completion can briefly regress while the final message events reconcile.
      // Keep final rendering enabled once observed so links and highlighting do not flicker.
      const cacheByContent = props.forceStreaming
        ? false
        : lastAppliedCacheByContent || !!props.cacheByContent;
      const renderModeChanged =
        // Lightweight mode changes code/diagram rendering, not prose, tables, or math.
        (isLightweight !== lastAppliedLightweight &&
          (lastAppliedStableHydrationFlags.copyButtons ||
            lastAppliedStableHydrationFlags.mermaid ||
            lastAppliedTailHydrationFlags.copyButtons ||
            lastAppliedTailHydrationFlags.mermaid)) ||
        disablePathLinkify !== lastAppliedDisablePathLinkify ||
        escapeRawHtml !== lastAppliedEscapeHtml;
      const preserveStreamingSegments = cacheByContent && lastAppliedScanState !== null;
      const segments = preserveStreamingSegments
        ? getStreamingMarkdownSegments(content, lastAppliedScanState)
        : getMarkdownRenderSegments(content, cacheByContent, lastAppliedScanState);
      const workspacePath = state.editorContext.workspacePath || '';
      const directory = sessionDirectory();
      const sessionContextKey = getSessionReferenceContextKey(content);
      const stableContentChanged =
        workspacePath !== lastAppliedWorkspacePath ||
        directory !== lastAppliedDirectory ||
        sessionContextKey !== lastAppliedSessionContextKey ||
        segments.stableContent !== lastAppliedStableContent ||
        renderModeChanged;
      const tailContentChanged =
        workspacePath !== lastAppliedWorkspacePath ||
        directory !== lastAppliedDirectory ||
        sessionContextKey !== lastAppliedSessionContextKey ||
        segments.tailContent !== lastAppliedTailContent ||
        // Completion reveals unfinished tail syntax; settled blocks are already final.
        cacheByContent !== lastAppliedCacheByContent ||
        renderModeChanged;
      const appendOnlyStableDelta =
        !renderModeChanged &&
        workspacePath === lastAppliedWorkspacePath &&
        directory === lastAppliedDirectory &&
        sessionContextKey === lastAppliedSessionContextKey
          ? stableMarkdownAppend.getDelta(
              lastAppliedStableContent,
              segments.stableContent,
              lastAppliedStableContentWasAppendOnlySafe
            )
          : null;
      const appendedStableHtml = appendOnlyStableDelta
        ? parseMarkdown(appendOnlyStableDelta, {
            cacheByContent: false,
            directory,
            disablePathLinkify,
            disableCodeHighlighting: isLightweight,
            allowMermaidHydration: isLightweight,
            escapeHtml: escapeRawHtml,
          })
        : null;
      const nextStableHtml =
        segments.stableContent.length === 0
          ? ''
          : stableContentChanged
            ? appendedStableHtml !== null
              ? `${lastAppliedStableHtml}${appendedStableHtml}`
              : parseMarkdown(segments.stableContent, {
                  cacheByContent: false,
                  directory,
                  disablePathLinkify,
                  disableCodeHighlighting: isLightweight,
                  allowMermaidHydration: isLightweight,
                  escapeHtml: escapeRawHtml,
                })
            : lastAppliedStableHtml;
      const tailParseOptions = {
        cacheByContent: segments.stableContent.length === 0 && cacheByContent,
        directory,
        disablePathLinkify,
        disableCodeHighlighting: segments.hasUnclosedFence || isLightweight,
        allowMermaidHydration: isLightweight && !segments.hasUnclosedFence,
        escapeHtml: escapeRawHtml,
      };
      const nextTailHtml = tailContentChanged
        ? cacheByContent
          ? parseMarkdown(segments.tailContent, tailParseOptions)
          : parseIncompleteStreamingMarkdown(segments.tailContent, tailParseOptions)
        : lastAppliedTailHtml;

      if (
        preserveStreamingSegments &&
        segments.stableContent &&
        !segments.hasUnclosedFence &&
        (stableContentChanged || tailContentChanged) &&
        stableMarkdownAppend.getDelta(segments.stableContent, content, false) !== null
      ) {
        // Reuse the already-sanitized segments on a virtual remount. The append guard
        // proves their boundary is independent; HTML and references keep full parsing.
        setCachedValue(
          renderedMarkdownCache,
          getRenderedMarkdownCacheKey(content, tailParseOptions),
          `${nextStableHtml}${nextTailHtml}`
        );
      }

      const stableChanged = nextStableHtml !== lastAppliedStableHtml;
      const tailChanged = nextTailHtml !== lastAppliedTailHtml;
      const tableScroll = stableChanged || tailChanged ? captureTableScroll(ref) : null;
      if (stableChanged) {
        if (appendedStableHtml !== null && stableRef) {
          // Hydrate only the sanitized delta so existing slots and link state survive.
          const appendedRoot = document.createElement('div');
          appendedRoot.innerHTML = appendedStableHtml;
          hydrateMarkdownRoot(appendedRoot, getMarkdownHydrationFlags(appendedStableHtml));
          stableHighlights.add(appendedRoot, cacheByContent ? 0 : 1);
          stableRef.append(...appendedRoot.childNodes);
        } else {
          disposeInlineSlots(stableRef);
          disposeRemoteImages(stableRef);
          disposeLinkTooltips(stableRef);
          if (stableRef) stableRef.innerHTML = nextStableHtml;
        }
        lastAppliedStableContent = segments.stableContent;
        lastAppliedStableHtml = nextStableHtml;
        lastAppliedStableContentWasAppendOnlySafe = appendOnlyStableDelta
          ? lastAppliedStableContentWasAppendOnlySafe &&
            isAppendOnlySafeMarkdown(appendOnlyStableDelta)
          : isAppendOnlySafeMarkdown(segments.stableContent);
        lastAppliedStableHydrationFlags = getMarkdownHydrationFlags(nextStableHtml);
        setStableHtml(nextStableHtml);
      } else if (stableContentChanged) {
        lastAppliedStableContent = segments.stableContent;
        lastAppliedStableContentWasAppendOnlySafe = isAppendOnlySafeMarkdown(
          segments.stableContent
        );
      }
      if (tailChanged) {
        disposeInlineSlots(tailRef);
        disposeRemoteImages(tailRef);
        disposeLinkTooltips(tailRef);
        lastAppliedTailContent = segments.tailContent;
        lastAppliedTailHtml = nextTailHtml;
        lastAppliedTailHydrationFlags = getMarkdownHydrationFlags(nextTailHtml);
        setTailHtml(nextTailHtml);
      } else if (tailContentChanged) {
        lastAppliedTailContent = segments.tailContent;
      }
      lastAppliedWorkspacePath = workspacePath;
      lastAppliedDirectory = directory;
      lastAppliedSessionContextKey = sessionContextKey;
      lastAppliedScanState = segments.scanState;
      lastAppliedCacheByContent = cacheByContent;
      lastAppliedLightweight = isLightweight;
      lastAppliedDisablePathLinkify = disablePathLinkify;
      lastAppliedEscapeHtml = escapeRawHtml;

      queueMicrotask(() => {
        if (stableChanged && appendedStableHtml === null) {
          hydrateMarkdownRoot(stableRef, lastAppliedStableHydrationFlags);
          if (!disposed) stableHighlights.reconcile([stableRef], cacheByContent ? 0 : 1);
        }
        if (tailChanged) {
          hydrateMarkdownRoot(tailRef, lastAppliedTailHydrationFlags);
          if (!disposed) tailHighlights.reconcile([tailRef], cacheByContent ? 0 : 1);
        }
        if (tableScroll && !disposed) restoreTableScroll(ref, tableScroll);
      });
    }
  }

  createEffect(
    () => ({
      content: props.content || '',
      sessionID: props.sessionID,
      cacheByContent: !!props.cacheByContent,
      forceStreaming: !!props.forceStreaming,
      lightweight: lw(),
      disablePathLinkify: !!props.disablePathLinkify,
      escapeRawHtml: !!props.escapeHtml,
      workspacePath: state.editorContext.workspacePath,
      directory: sessionDirectory(),
      sessionContextKey: getSessionReferenceContextKey(props.content || ''),
    }),
    ({ content, sessionID }) => {
      pendingContent = content;
      // A newly mounted part already has its full text. Update retained parts in
      // the same commit so the follower never measures a half-restored reply.
      if (untrack(() => isMissedTranscriptPending(sessionID))) {
        if (rafId !== null) cancelAnimationFrame(rafId);
        untrack(flushPending);
      } else if (rafId === null) {
        rafId = requestAnimationFrame(flushPending);
      }
    }
  );

  createEffect(
    () => props.inlineSlots?.map((slot) => slot.marker),
    () => {
      queueMicrotask(() => {
        hydrateInlineSlots(stableRef);
        hydrateInlineSlots(tailRef);
      });
    }
  );

  createEffect(theme, (nextTheme, previousTheme) => {
    // The first run is the theme the diagrams were rendered with.
    if (previousTheme === undefined || nextTheme === previousTheme) return;
    closeMermaidPreview();
    resetMermaidDiagramsForThemeForTests(stableRef);
    resetMermaidDiagramsForThemeForTests(tailRef);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        void hydrateMermaidDiagramsForTests(stableRef);
        void hydrateMermaidDiagramsForTests(tailRef);
      });
    });
  });

  const copyTimeouts = new Set<ReturnType<typeof setTimeout>>();

  onCleanup(() => {
    disposed = true;
    if (mermaidPreview()) {
      postMessage({ type: 'vscode/mermaid-preview', payload: { open: false } });
    }
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    stableHighlights.dispose();
    citationLinks.dispose();
    tailHighlights.dispose();
    disposeInlineSlots();
    disposeRemoteImages();
    disposeLinkTooltips();
    for (const id of copyTimeouts) clearTimeout(id);
    copyTimeouts.clear();
  });

  function handleClick(e: MouseEvent) {
    // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
    const mermaidCopy = (e.target as HTMLElement).closest<HTMLButtonElement>(
      'button[data-mermaid-copy]'
    );
    if (mermaidCopy) {
      const diagram = mermaidCopy.closest<HTMLElement>('.mermaid-diagram');
      const source = decodeCopyPayload(diagram?.dataset.mermaidSource || '');
      if (source) void writeClipboard(source);
      mermaidCopy.replaceChildren(createUiIconElement(checkIcon, { width: 14, height: 14 }));
      const tid = setTimeout(() => {
        copyTimeouts.delete(tid);
        mermaidCopy.replaceChildren(createUiIconElement(copyIcon, { width: 14, height: 14 }));
      }, 1500);
      copyTimeouts.add(tid);
      return;
    }

    // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
    const mermaidExpand = (e.target as HTMLElement).closest<HTMLButtonElement>(
      'button[data-mermaid-expand]'
    );
    if (mermaidExpand) {
      const diagram = mermaidExpand.closest<HTMLElement>('.mermaid-diagram');
      const svg = diagram?.querySelector<SVGSVGElement>('.mermaid-diagram-output > svg');
      const source = decodeCopyPayload(diagram?.dataset.mermaidSource || '');
      if (!svg || !source) return;
      setMermaidPreview({ svg: svg.outerHTML });
      postMessage({ type: 'vscode/mermaid-preview', payload: { open: true } });
      return;
    }

    // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-copy]');
    if (btn) {
      const block = btn.closest('.interactive-result-code-block');
      const code = block?.querySelector('code');
      if (!code) return;
      const copyText = sanitizeCopyText(
        btn.dataset.copyText ? decodeCopyPayload(btn.dataset.copyText) : (code.textContent ?? '')
      );
      if (!copyText) return;
      void writeClipboard(copyText);
      btn.replaceChildren(createUiIconElement(checkIcon, { width: 14, height: 14 }));
      const tid = setTimeout(() => {
        copyTimeouts.delete(tid);
        btn.replaceChildren(createUiIconElement(copyIcon, { width: 14, height: 14 }));
      }, 1500);
      copyTimeouts.add(tid);
      return;
    }

    // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
    const link = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[data-file]');
    if (link) {
      e.preventDefault();
      // The host forwards bubbled anchor clicks even when default is prevented.
      e.stopPropagation();
      if (link.classList.contains('is-unavailable') || link.dataset.fileValidated !== 'true')
        return;
      try {
        const payload = JSON.parse(link.dataset.file || '{}');
        void openFileReference({
          path: payload.path,
          line: payload.line,
          endLine: payload.endLine,
          fragment: payload.fragment,
        })
          .then((status) => {
            if (status !== 'unavailable') return;
            link.classList.add('is-unavailable');
            link.setAttribute('aria-disabled', 'true');
            link.removeAttribute('href');
            const label = link.getAttribute('aria-label') || link.textContent || 'file';
            const message = `File not found: ${label}`;
            linkTooltips.get(link)?.setContent(message);
            showSessionActionFeedback(message, 'warning');
          })
          .catch(() => showSessionActionFeedback('Could not open file', 'warning'));
      } catch (err) {
        logWarn('markdown file-path-link payload parse', err);
      }
      return;
    }

    // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
    const sessionLink = (e.target as HTMLElement).closest<HTMLAnchorElement>(
      'a.session-reference-link'
    );
    if (sessionLink?.dataset.sessionId) {
      e.preventDefault();
      e.stopPropagation();
      if (sessionLink.dataset.sessionExternal === 'true') {
        void client.varro.session
          .openReference(sessionLink.dataset.sessionId)
          .catch(() => showSessionActionFeedback('Could not open the project window', 'warning'));
        return;
      }
      if (state.activeSessionId) {
        rememberDirectSessionReturn(sessionLink.dataset.sessionId, state.activeSessionId);
      }
      void selectSession(sessionLink.dataset.sessionId, {
        directory: sessionLink.dataset.sessionDirectory,
      });
      return;
    }

    // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
    const anchor = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
    if (anchor?.dataset.external === 'true') {
      const href = anchor.getAttribute('href');
      if (isSafeExternalHref(href)) {
        e.preventDefault();
        // VS Code's webview host forwards bubbled link clicks even when default is prevented.
        e.stopPropagation();
        postMessage({ type: 'vscode/open-external', payload: { url: href! } });
      }
      return;
    }

    const reference = anchor && parseLocalFileHref(anchor.getAttribute('href') || '');
    if (reference) {
      e.preventDefault();
      e.stopPropagation();
      void openFileReference({
        path: reference.path,
        line: reference.line,
        endLine: reference.endLine,
        fragment: reference.fragment,
      });
    }
  }

  function handleDragStart(event: DragEvent) {
    if (!(event.target instanceof Element) || !event.dataTransfer) return;
    const anchor = event.target.closest<HTMLAnchorElement>('a[data-file]');
    if (!anchor || anchor.dataset.fileValidated !== 'true') return;

    let path: string;
    try {
      path = getString(asRecord(JSON.parse(anchor.dataset.file ?? ''))?.path);
    } catch {
      // Malformed file metadata must not export a webview-relative URL.
      event.preventDefault();
      return;
    }
    if (!path || !isAbsolutePath(path)) {
      event.preventDefault();
      return;
    }

    const encodedPath = normalizePath(path)
      .split('/')
      .map(encodeURIComponent)
      .join('/')
      .replace(/^([a-z])%3A\//i, '$1:/');
    const uri = encodedPath.startsWith('//')
      ? `file:${encodedPath}`
      : `file://${encodedPath.startsWith('/') ? '' : '/'}${encodedPath}`;
    const transfer = event.dataTransfer;
    transfer.clearData();
    transfer.effectAllowed = 'copy';
    transfer.setData('text/plain', path);
    transfer.setData('text/uri-list', uri);
    // VS Code's terminal and editor drop handlers consume this resource list.
    transfer.setData('ResourceURLs', JSON.stringify([uri]));
  }

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    ref?.addEventListener('click', handleClick);
    ref?.addEventListener('dragstart', handleDragStart);
    if (ref) cleanups.push(markdownCitationSelection.bind(ref));
    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });
  // Hydration registers declarative tooltip and portal children. Do not call render()
  // here: its implicit flush would run inside this effect's apply phase.
  createEffect(
    () => null,
    () => {
      // One-time mount hydration with the current link context. Later input changes
      // re-render through the update effect, which hydrates again.
      untrack(() => {
        hydrateMarkdownRoot(stableRef, lastAppliedStableHydrationFlags);
        hydrateMarkdownRoot(tailRef, lastAppliedTailHydrationFlags);
        stableHighlights.reconcile([stableRef], initial.cacheByContent ? 0 : 1);
        tailHighlights.reconcile([tailRef], initial.cacheByContent ? 0 : 1);
      });
    }
  );
  onCleanup(() => {
    ref?.removeEventListener('click', handleClick);
    ref?.removeEventListener('dragstart', handleDragStart);
  });

  const remoteImagesEnabled = createMemo(() => state.remoteImages !== 'off');

  return (
    <>
      <div
        ref={ref}
        class={`rendered-markdown${remoteImagesEnabled() ? ' remote-images-enabled' : ''}${props.class ? ` ${props.class}` : ''}`}
      >
        <div
          ref={stableRef}
          data-markdown-segment="stable"
          style={{ display: stableHtml() ? 'contents' : 'none' }}
          innerHTML={lastAppliedStableHtml}
        />
        <div
          ref={tailRef}
          data-markdown-segment="tail"
          style={{ display: tailHtml() ? 'contents' : 'none' }}
          innerHTML={tailHtml()}
        />
      </div>
      <For each={linkTooltipAnchors()}>
        {(anchor) => {
          const tooltip = linkTooltips.get(anchor)!;
          return (
            <Tooltip
              target={anchor}
              content={tooltip.content()}
              disabled={tooltip.redundant()}
              delay={400}
            />
          );
        }}
      </For>
      <For each={markdownIslands()}>
        {(island) => <Portal mount={island.host}>{island.render()}</Portal>}
      </For>
      <MermaidPreviewOverlay preview={mermaidPreview()} onClose={closeMermaidPreview} />
    </>
  );
}

function MermaidPreviewOverlay(props: { preview: { svg: string } | null; onClose: () => void }) {
  createEffect(
    () => props.preview,
    (preview) => {
      const cleanups: Array<() => void> = [];

      if (!preview)
        return () => {
          for (const cleanup of cleanups.toReversed()) cleanup();
        };
      const handleKeydown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        props.onClose();
      };
      window.addEventListener('keydown', handleKeydown);
      cleanups.push(() => window.removeEventListener('keydown', handleKeydown));

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }
  );

  return (
    <Show when={props.preview}>
      {(preview) => {
        const focus = modalFocus();
        return (
          <Portal>
            <div
              ref={focus}
              class="mermaid-preview-overlay"
              role="dialog"
              aria-modal="true"
              aria-label="Mermaid diagram preview"
              onClick={props.onClose}
            >
              <div class="mermaid-preview-toolbar">
                <button
                  type="button"
                  aria-label="Close diagram preview"
                  title="Close diagram preview"
                  onClick={(event) => {
                    event.stopPropagation();
                    props.onClose();
                  }}
                >
                  <UiIcon source={xmarkIcon} width={14} height={14} />
                </button>
              </div>
              <div
                // The overlay is modal, so its diagram cannot change while it is open.
                ref={(element) =>
                  element.replaceChildren(
                    createSanitizedMermaidFragment(untrack(() => preview().svg))
                  )
                }
                class="mermaid-preview-canvas"
                onClick={(event) => event.stopPropagation()}
              />
            </div>
          </Portal>
        );
      }}
    </Show>
  );
}
