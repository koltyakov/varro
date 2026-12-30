/* oxlint-disable anti-slop/no-unknown-parameters -- Webview state serialization accepts protocol-owned values of varied concrete types. */
import { randomBytes } from 'crypto';
import type { InitialWebviewState } from '../shared/protocol';

export type WebviewAssetUris = {
  scriptUri: string;
  cssUri: string;
  version: string;
  modulePreloadUris?: string[];
};

const LOADING_STYLES = `
html, body, #root { width: 100%; height: 100%; margin: 0; }
html > body { padding: 0; }
body { background: var(--vscode-sideBar-background, #181818); }
/* Keep the fallback readable even if the webview stylesheet could not load. */
:where(.varro-startup-error) {
  box-sizing: border-box;
  display: grid;
  place-content: safe center;
  min-height: 100vh;
  padding: 24px;
  color: var(--vscode-foreground, #ccc);
  font: 13.5px/20px var(--vscode-font-family, system-ui, sans-serif);
}
:where(.varro-startup-error h2) { font-size: 18px; }
:where(.varro-startup-error h2)::before { content: '!'; margin-right: 8px; }
.varro-startup-loading {
  box-sizing: border-box;
  display: flex;
  min-height: 100%;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 16px;
  padding: 40px 32px;
  text-align: center;
  font-family: var(--vscode-font-family, system-ui, sans-serif);
  color: var(--vscode-foreground, #cccccc);
}
.varro-startup-logo {
  width: clamp(64px, 12vw, 88px);
  height: auto;
  filter: grayscale(1);
  user-select: none;
  -webkit-user-drag: none;
  animation: varro-startup-logo-pulse 1.5s ease-in-out infinite;
}
@keyframes varro-startup-logo-pulse {
  0%, 100% { opacity: 0.4; }
  50% { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .varro-startup-logo { animation: none; }
}
.varro-startup-dots { display: flex; gap: 8px; }
.varro-startup-dot {
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  background: var(--vscode-focusBorder, #007fd4);
  animation: varro-startup-pulse 1.5s ease-in-out infinite;
}
.varro-startup-dot:nth-child(2) { animation-delay: 0.3s; }
.varro-startup-dot:nth-child(3) { animation-delay: 0.6s; }
@keyframes varro-startup-pulse {
  0%, 100% { opacity: 0.35; transform: scale(0.85); }
  50% { opacity: 1; transform: scale(1); }
}`;

const LOADING_MARKUP = `<div class="varro-startup-loading" role="status" aria-label="Loading workspace">
    <div class="varro-startup-dots" aria-hidden="true">
      <span class="varro-startup-dot"></span>
      <span class="varro-startup-dot"></span>
      <span class="varro-startup-dot"></span>
    </div>
  </div>`;

type StartupLogoOptions = {
  logoUri: string;
  cspSource: string;
};

function renderStartupMarkup(logoUri: string) {
  if (!logoUri) return LOADING_MARKUP;
  return `<div class="varro-startup-loading" role="status" aria-label="Loading workspace">
    <img class="varro-startup-logo" src="${escapeHtmlAttribute(logoUri)}" width="256" height="256" alt="Varro" draggable="false" fetchpriority="high" />
  </div>`;
}

export function renderWebviewLoadingHtml(options?: StartupLogoOptions) {
  return /*html*/ `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${options?.cspSource ?? ''} data:; style-src 'unsafe-inline';" />
  <title>Varro</title>
  <style>${LOADING_STYLES}</style>
</head>
<body>
  <div id="root">${renderStartupMarkup(options?.logoUri ?? '')}</div>
</body>
</html>`;
}

export function renderEditorWebviewPlaceholderHtml(options?: StartupLogoOptions) {
  return /*html*/ `<!DOCTYPE html>
<html lang="en" style="height:100%;background:var(--vscode-editor-background,#1e1e1e)">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${options?.cspSource ?? ''} data:; style-src 'unsafe-inline';" />
  <style>${LOADING_STYLES}
    body { background: var(--vscode-editor-background, #1e1e1e); }
  </style>
</head>
<body>
  <div id="root">${renderStartupMarkup(options?.logoUri ?? '')}</div>
</body>
</html>`;
}

export function renderWebviewHtml(
  cspSource: string,
  initialState: InitialWebviewState,
  assets: WebviewAssetUris
) {
  const nonce = randomNonce();
  const serializedInitialState = serializeForInlineScript(initialState);
  const scriptUri = appendCacheKey(assets.scriptUri, assets.version);
  const cssUri = appendCacheKey(assets.cssUri, assets.version);
  // Keep the hashed import URLs unchanged so the module loader reuses these
  // fetches. Adding the entry's cache key would download dependencies twice.
  const modulePreloads = (assets.modulePreloadUris ?? [])
    .map(
      (uri) =>
        `\n  <link rel="modulepreload" nonce="${nonce}" href="${escapeHtmlAttribute(uri)}" />`
    )
    .join('');
  const logoPreload = initialState.emptyStateLogoUri
    ? `\n  <link rel="preload" as="image" href="${escapeHtmlAttribute(initialState.emptyStateLogoUri)}" fetchpriority="high" />`
    : '';
  const serializedImportMap = serializeForInlineScript({
    imports: { [assets.scriptUri]: scriptUri },
  });
  const isEditorSurface = initialState.webviewContext?.surface === 'editor';
  const htmlClass = isEditorSurface
    ? ' class="varro-editor-surface varro-editor-layout-pending"'
    : '';
  const editorLoadingStyles = isEditorSurface
    ? '\nbody { background: var(--vscode-editor-background, #1e1e1e); }'
    : '';

  return /*html*/ `<!DOCTYPE html>
<html lang="en"${htmlClass}>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${cspSource} data:; script-src 'nonce-${nonce}' ${cspSource}; worker-src blob:; connect-src ${cspSource}; style-src 'unsafe-inline' ${cspSource}; font-src ${cspSource} data:;" />
  <title>Varro</title>
  <style>${LOADING_STYLES}${editorLoadingStyles}</style>${logoPreload}
  <link rel="stylesheet" href="${escapeHtmlAttribute(cssUri)}" />${modulePreloads}
</head>
<body>
  <div id="root">${renderStartupMarkup(initialState.emptyStateLogoUri)}</div>
  <script nonce="${nonce}">
    (function() {
      var active = true;
      var handleFailure = function(event) {
        if (!active) return;
        var failure = event;
        if (event && 'reason' in event) failure = event.reason;
        else if (event && 'error' in event && event.error !== undefined) failure = event.error;
        console.error('Varro webview bootstrap failed', failure);
        event.preventDefault();
        clearHandlers();
        try {
          if (typeof window.__cleanupVarroBridge === 'function') {
            window.__cleanupVarroBridge();
          }
        } catch (error) {
          console.error('Varro webview bridge cleanup failed', error);
        }
        var root = document.getElementById('root');
        if (!root) return;
        root.replaceChildren();
        var fallback = document.createElement('div');
        fallback.setAttribute('role', 'alert');
        fallback.className = 'server-status-surface varro-startup-error';
        var content = document.createElement('div');
        content.className = 'server-status-content';
        var title = document.createElement('h2');
        title.textContent = 'Something went wrong';
        var message = document.createElement('p');
        message.textContent = 'Varro could not start. Reload the sidebar to try again.';
        content.append(title, message);
        fallback.append(content);
        root.append(fallback);
      };
      var clearHandlers = function() {
        if (!active) return;
        active = false;
        window.removeEventListener('error', handleFailure);
        window.removeEventListener('unhandledrejection', handleFailure);
        if (window.__clearVarroBootstrapFailureHandlers === clearHandlers) {
          delete window.__clearVarroBootstrapFailureHandlers;
        }
      };
      window.addEventListener('error', handleFailure);
      window.addEventListener('unhandledrejection', handleFailure);
      window.__clearVarroBootstrapFailureHandlers = clearHandlers;
    })();
    const vscode = acquireVsCodeApi();
    window.__initialWebviewState = ${serializedInitialState};
    window.__initialTheme = window.__initialWebviewState.theme;
    window.__sendToExtension = function(msg) { vscode.postMessage(msg); };
    window.__vscodeWebviewState = {
      getState: function() { return vscode.getState() || {}; },
      setState: function(state) { vscode.setState(state); },
    };
  </script>
  <script type="importmap" nonce="${nonce}">${serializedImportMap}</script>
  <script type="module" nonce="${nonce}" src="${escapeHtmlAttribute(scriptUri)}"></script>
</body>
</html>`;
}

function randomNonce(): string {
  const bytes = randomBytes(24);
  return bytes.toString('base64url');
}

function appendCacheKey(uri: string, cacheKey: string): string {
  const separator = uri.includes('?') ? '&' : '?';
  return `${uri}${separator}v=${encodeURIComponent(cacheKey)}`;
}

function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (char) => {
    switch (char) {
      case '<':
        return '\\u003C';
      case '>':
        return '\\u003E';
      case '&':
        return '\\u0026';
      case '\u2028':
        return '\\u2028';
      case '\u2029':
        return '\\u2029';
      default:
        return char;
    }
  });
}

function escapeHtmlAttribute(value: string): string {
  return value.replace(/[&"<]/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '"':
        return '&quot;';
      case '<':
        return '&lt;';
      default:
        return char;
    }
  });
}
