import { render } from '@solidjs/web';
import { startHostExtension } from './host/extensions';
import { AppRoot } from './App';
import { cleanupBridge, initializeBridge, postMessage } from './lib/bridge';
// oxlint-disable-next-line no-unassigned-import
import './index.css';
// oxlint-disable-next-line no-unassigned-import
import 'katex/dist/katex.min.css';
import { applyChatFontConfig } from './lib/chat-font-config';
import { isFunction } from './lib/runtime-values';
import { readInitialWebviewState } from './lib/state-stored-values';
import { startSteppedAnimationClock } from './lib/stepped-animation-clock';

const STARTUP_HANDLERS_KEY = '__clearVarroBootstrapFailureHandlers';
const APP_CLEANUP_KEY = '__cleanupVarroApp';
const EDITOR_SURFACE_CLASS = 'varro-editor-surface';
const EDITOR_LAYOUT_PENDING_CLASS = 'varro-editor-layout-pending';
const EDITOR_LAYOUT_SETTLE_MS = 50;
const EDITOR_LAYOUT_MAX_WAIT_MS = 250;
type BootstrapWindow = Window & {
  __clearVarroBootstrapFailureHandlers?: () => void;
  __cleanupVarroApp?: () => void;
};
// SAFETY: The bootstrap script may install this optional cleanup callback on window.
const bootstrapWindow = window as BootstrapWindow;

function logWebviewError<T>(message: string, error: T) {
  // oxlint-disable-next-line no-console
  console.error(message, error);
}

function clearStartupHandlers() {
  const clear = bootstrapWindow[STARTUP_HANDLERS_KEY];
  if (isFunction(clear)) clear();
  if (bootstrapWindow[STARTUP_HANDLERS_KEY] === clear) {
    delete bootstrapWindow[STARTUP_HANDLERS_KEY];
  }
}

function cleanupBridgeSafe() {
  try {
    cleanupBridge();
  } catch (error) {
    logWebviewError('Varro webview bridge cleanup failed', error);
  }
}

function trackEditorLayoutSettling() {
  const html = document.documentElement;
  let settleTimer: number | undefined;
  let settleFrame: number | undefined;
  let maxWaitTimer: number | undefined;

  const cancelSettle = () => {
    if (settleTimer !== undefined) window.clearTimeout(settleTimer);
    if (settleFrame !== undefined) window.cancelAnimationFrame(settleFrame);
    settleTimer = undefined;
    settleFrame = undefined;
  };
  const cancelMaxWait = () => {
    if (maxWaitTimer !== undefined) window.clearTimeout(maxWaitTimer);
    maxWaitTimer = undefined;
  };
  const reveal = () => {
    cancelSettle();
    cancelMaxWait();
    html.classList.remove(EDITOR_LAYOUT_PENDING_CLASS);
  };
  const settle = () => {
    cancelSettle();
    // Keep the brief host-layout hold, but never let a continuous drag extend it indefinitely.
    if (maxWaitTimer === undefined) {
      maxWaitTimer = window.setTimeout(reveal, EDITOR_LAYOUT_MAX_WAIT_MS);
    }
    settleTimer = window.setTimeout(() => {
      settleTimer = undefined;
      settleFrame = window.requestAnimationFrame(reveal);
    }, EDITOR_LAYOUT_SETTLE_MS);
  };
  const handleVisibilityChange = () => {
    // Only the first layout needs a hold. Retained tabs must not hide painted content again.
    if (!html.classList.contains(EDITOR_LAYOUT_PENDING_CLASS)) return;
    cancelSettle();
    cancelMaxWait();
    if (document.visibilityState !== 'hidden') settle();
  };
  const handleResize = () => {
    if (document.visibilityState === 'hidden') return;
    if (html.classList.contains(EDITOR_LAYOUT_PENDING_CLASS)) settle();
  };

  html.classList.add(EDITOR_LAYOUT_PENDING_CLASS);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('resize', handleResize);
  if (document.visibilityState !== 'hidden') settle();

  return () => {
    reveal();
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('resize', handleResize);
  };
}

export function showBootstrapFailure(root: HTMLElement) {
  const fallback = document.createElement('div');
  fallback.setAttribute('role', 'alert');
  fallback.style.cssText =
    'box-sizing:border-box;display:flex;min-height:100vh;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center;font-family:system-ui,sans-serif;color:var(--vscode-errorForeground,#f48771);background:var(--vscode-sideBar-background,#181818)';

  const title = document.createElement('strong');
  title.textContent = 'Something went wrong';
  const message = document.createElement('span');
  message.textContent = 'Varro could not start. Reload the sidebar to try again.';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Reload sidebar';
  button.addEventListener('click', () => postMessage({ type: 'webview/reload' }));
  fallback.append(title, message, button);
  root.replaceChildren(fallback);
}

export function bootstrap(root: HTMLElement) {
  const initialState = readInitialWebviewState();
  const isEditorSurface = initialState.webviewContext?.surface === 'editor';
  // Menus follow the local webview even when the extension host runs remotely.
  document.documentElement.classList.toggle(
    'varro-macos',
    /Macintosh|Mac OS X/.test(navigator.userAgent)
  );
  document.documentElement.dataset.chatMaxWidth = initialState.chatMaxWidth ?? 'standard';
  document.documentElement.dataset.composerMaxWidth = initialState.composerMaxWidth ?? 'matchChat';
  if (
    initialState.chatFontSize !== undefined &&
    initialState.chatEditorFontSize !== undefined &&
    initialState.chatFontFamily !== undefined
  ) {
    applyChatFontConfig({
      chatFontSize: initialState.chatFontSize,
      chatEditorFontSize: initialState.chatEditorFontSize,
      chatFontFamily: initialState.chatFontFamily,
    });
  }
  document.documentElement.classList.toggle(EDITOR_SURFACE_CLASS, isEditorSurface);
  const stopTrackingEditorLayout = isEditorSurface ? trackEditorLayoutSettling() : undefined;
  const stopSteppedAnimationClock = startSteppedAnimationClock();
  let dispose: (() => void) | undefined;
  let failed = false;
  const disposeWebview = () => {
    try {
      dispose?.();
    } catch (error) {
      logWebviewError('Varro webview disposal failed', error);
    }
    dispose = undefined;
    cleanupBridgeSafe();
  };
  const fail = <T,>(error: T) => {
    if (failed) return;
    failed = true;
    logWebviewError('Varro webview bootstrap failed', error);
    try {
      clearStartupHandlers();
    } catch (cleanupError) {
      logWebviewError('Varro webview startup handler cleanup failed', cleanupError);
    }
    disposeWebview();
    showBootstrapFailure(root);
  };

  try {
    root.replaceChildren();
    dispose = render(() => <AppRoot />, root);
    clearStartupHandlers();
  } catch (error) {
    fail(error);
  }

  return () => {
    try {
      clearStartupHandlers();
    } catch (error) {
      logWebviewError('Varro webview startup handler cleanup failed', error);
    }
    disposeWebview();
    stopTrackingEditorLayout?.();
    stopSteppedAnimationClock();
    delete document.documentElement.dataset.chatMaxWidth;
    delete document.documentElement.dataset.composerMaxWidth;
    document.documentElement.classList.remove(EDITOR_SURFACE_CLASS, 'varro-macos');
  };
}

export function bootstrapWebview(root: HTMLElement | null) {
  if (root) return bootstrap(root);

  logWebviewError('Varro webview bootstrap failed', new Error('Webview root element not found'));
  try {
    clearStartupHandlers();
  } catch (error) {
    logWebviewError('Varro webview startup handler cleanup failed', error);
  }
  cleanupBridgeSafe();
  return undefined;
}

export function startWebview(root: HTMLElement | null) {
  bootstrapWindow[APP_CLEANUP_KEY]?.();
  const stopHost = startHostExtension();
  initializeBridge();
  const cleanup = bootstrapWebview(root);
  if (!cleanup) {
    stopHost();
    delete bootstrapWindow[APP_CLEANUP_KEY];
    return undefined;
  }
  const cleanupCurrentApp = () => {
    cleanup();
    stopHost();
    if (bootstrapWindow[APP_CLEANUP_KEY] === cleanupCurrentApp) {
      delete bootstrapWindow[APP_CLEANUP_KEY];
    }
  };
  bootstrapWindow[APP_CLEANUP_KEY] = cleanupCurrentApp;
  return cleanupCurrentApp;
}

startWebview(document.getElementById('root'));
