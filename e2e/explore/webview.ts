// Bombadil specification for scripts/ai-explore.mjs. Every export is a rule or an action generator.
import { always, now } from '@antithesishq/bombadil';
import { actions, extract, getFingerprint, weighted } from '@antithesishq/bombadil/browser';
import {
  clicks,
  hovers,
  inputs,
  scroll,
  waitOnce,
} from '@antithesishq/bombadil/browser/defaults/actions';

export {
  noConsoleErrors,
  noHttpErrorCodes,
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from '@antithesishq/bombadil/browser/defaults/properties';

/** The parts of the harness state in e2e/harness/main.ts that the rules compare the page with. */
interface Harness {
  requests: { method: string; path: string; body?: { messageID?: string } }[];
  permissionResponses: { permissionId: string }[];
  getPendingPermissions(): { sessionID: string }[];
  /** Set once the webview has loaded. */
  getComposerState?(): { activeSessionId: string | null };
}

const harnessOf = (window: Window) =>
  // SAFETY: The harness page defines this global before it loads the webview.
  (window as Window & { __varroE2E?: Harness }).__varroE2E;

const mounted = extract(({ document }) => document.querySelector('.interactive-session') !== null);

// The page and #root clip their content, so check the containers that would lose it.
const layout = extract(({ document, window }) => ({
  width: window.innerWidth,
  overflow: Math.max(
    ...['#root', '.interactive-session', '.interactive-list', '.chat-input-container'].map(
      (selector) => {
        const element = document.querySelector(selector);
        return element ? element.scrollWidth - element.clientWidth : 0;
      }
    )
  ),
}));

const promptIds = extract(({ window }) =>
  (harnessOf(window)?.requests ?? []).flatMap(({ method, path, body }) =>
    method === 'POST' && /\/prompt_async(?:\?|$)/.test(path) ? [body?.messageID ?? ''] : []
  )
);
const answeredIds = extract(({ window }) =>
  (harnessOf(window)?.permissionResponses ?? []).map(({ permissionId }) => permissionId)
);

const permissionInOpenChat = extract(({ document, window }) => {
  const harness = harnessOf(window);
  const active = harness?.getComposerState?.().activeSessionId;
  return (
    // The session list keeps the last chat active after it replaces the transcript.
    document.querySelector('.interactive-list') !== null &&
    (harness?.getPendingPermissions() ?? []).some(({ sessionID }) => sessionID === active)
  );
});
const permissionPrompt = extract(
  ({ document }) => document.querySelector('.permission-prompt') !== null
);

const unique = (ids: string[]) => new Set(ids).size === ids.length;

export const staysMounted = always(
  now(() => mounted.current).implies(always(() => mounted.current))
);
export const noHorizontalOverflow = always(() => layout.current.overflow <= 1);
// The harness never loses a reply, so Varro has no reason to retry with the same message ID.
export const promptSentOnce = always(() => unique(promptIds.current));
export const permissionAnsweredOnce = always(() => unique(answeredIds.current));
// Random clicks leave the chat within half a second, so a time limit would almost never expire.
export const pendingPermissionIsVisible = always(
  () => !permissionInOpenChat.current || permissionPrompt.current
);

/** Where to click an element, or null if that point is outside the viewport. */
function clickTarget(window: Window, element: Element | null) {
  const rect = element?.getBoundingClientRect();
  if (!element || !rect?.width || !rect.height) return null;
  const point = { x: rect.left + rect.width / 3, y: rect.top + rect.height / 2 };
  // Bombadil ends the run on a negative coordinate.
  if (point.x < 0 || point.y < 0 || point.x >= window.innerWidth || point.y >= window.innerHeight) {
    return null;
  }
  return { Click: { fingerprint: getFingerprint(element), point } };
}

// The default inputs skip the composer because it is contenteditable.
const composer = extract(({ document, window }) => {
  const element = document.querySelector('[role="textbox"][aria-multiline="true"]');
  return {
    focused: element !== null && document.activeElement === element,
    click: clickTarget(window, element),
  };
});
const compose = actions(() => {
  const { focused, click } = composer.current;
  if (!focused) return click ? [click] : [];
  return [
    { TypeText: { text: { Text: [1, 40] } } },
    // Open the command, mention and reference menus.
    { TypeText: { text: { Regexp: '[/@#][a-z]{0,6}' } } },
    { PressKey: { code: 13 } },
    { PressKey: { code: 13, shift: true } },
    { PressKey: { code: 8 } },
    { PressKey: { code: 27 } },
    { PressKey: { code: 38 } },
  ];
});
// Most rules apply inside a chat, and one click on Back leaves it. Return more often than by chance.
const sessionRow = extract(({ document, window }) =>
  document.querySelector('.interactive-list')
    ? null
    : clickTarget(window, document.querySelector('.session-item'))
);
const openChat = actions(() => (sessionRow.current ? [sessionRow.current] : []));
// The default viewports follow media queries. A sidebar can have any width.
const resize = actions(() => [{ SetViewport: { width: [300, 1200], height: [380, 900] } }]);

const explore = weighted([
  [60, clicks],
  [50, compose],
  [20, inputs],
  [20, openChat],
  [30, scroll],
  [10, hovers],
  [5, resize],
  [5, waitOnce],
]).when(mounted);
// Without an action Bombadil ends the run, so wait for the webview to load.
const load = actions(() => (mounted.current ? [] : ['Wait']));
export const webviewActions = weighted([
  [1, explore],
  [1, load],
]);
