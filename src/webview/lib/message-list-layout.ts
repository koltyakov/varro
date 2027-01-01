type QueuedMessageRemovalHandler = (queuedMessageId: string) => void;
type PermissionRemovalHandler = (
  permissionId: string,
  removeGroup: boolean,
  rejected: boolean
) => void;

let queuedMessageRemovalHandler: QueuedMessageRemovalHandler | null = null;
let permissionRemovalHandler: PermissionRemovalHandler | null = null;
let presentationFlushHandler: ((sessionId: string) => void) | null = null;
let missedTranscriptHandler: ((sessionId: string, pending: boolean) => void) | null = null;
let missedTranscriptPending: ((sessionId: string) => boolean) | undefined;
let transcriptSyncHandler: ((sessionId: string) => void) | null = null;
let todoCollapseHandler: ((element: HTMLElement) => void) | null = null;
let composerCollapseHandler: ((element: HTMLElement, height: number) => void) | null = null;
let messageBlockRemovalHandler: ((element: HTMLElement) => void) | null = null;
let inlineDiffLoadHandler:
  | ((sessionId: string, messageId: string) => (() => void) | undefined)
  | null = null;
let inlineDiffMountHandler: ((element: HTMLElement, messageId: string) => void) | undefined;
type PermissionReply = 'once' | 'always' | 'reject';
const permissionRemovalIntents = new Map<string, { reply: PermissionReply; token: object }>();

export function registerTodoCollapseHandler(handler: (element: HTMLElement) => void) {
  todoCollapseHandler = handler;
  return () => {
    if (todoCollapseHandler === handler) todoCollapseHandler = null;
  };
}

export function prepareForTodoCollapse(element: HTMLElement) {
  todoCollapseHandler?.(element);
}

export function registerComposerCollapseHandler(
  handler: (element: HTMLElement, height: number) => void
) {
  composerCollapseHandler = handler;
  return () => {
    if (composerCollapseHandler === handler) composerCollapseHandler = null;
  };
}

export function prepareForComposerCollapse(element: HTMLElement, height: number) {
  composerCollapseHandler?.(element, height);
}

export function registerMessageBlockRemovalHandler(handler: (element: HTMLElement) => void) {
  messageBlockRemovalHandler = handler;
  return () => {
    if (messageBlockRemovalHandler === handler) messageBlockRemovalHandler = null;
  };
}

export function prepareForMessageBlockRemoval(element: HTMLElement) {
  messageBlockRemovalHandler?.(element);
}

export function registerInlineDiffLoadHandler(
  handler: (sessionId: string, messageId: string) => (() => void) | undefined,
  onMount: (element: HTMLElement, messageId: string) => void
) {
  inlineDiffLoadHandler = handler;
  inlineDiffMountHandler = onMount;
  return () => {
    if (inlineDiffLoadHandler === handler) {
      inlineDiffLoadHandler = null;
      inlineDiffMountHandler = undefined;
    }
  };
}

export function notifyInlineDiffMount(element: HTMLElement, messageId: string) {
  inlineDiffMountHandler?.(element, messageId);
}

export function trackInlineDiffLoad(sessionId: string, messageId: string) {
  return inlineDiffLoadHandler?.(sessionId, messageId);
}

export function registerPresentationFlushHandler(handler: (sessionId: string) => void) {
  presentationFlushHandler = handler;
  return () => {
    if (presentationFlushHandler === handler) presentationFlushHandler = null;
  };
}

export function flushMessagePresentation(sessionId: string) {
  presentationFlushHandler?.(sessionId);
}

export function registerMissedTranscriptHandler(
  handler: (sessionId: string, pending: boolean) => void,
  isPending?: (sessionId: string) => boolean
) {
  missedTranscriptHandler = handler;
  missedTranscriptPending = isPending;
  return () => {
    if (missedTranscriptHandler !== handler) return;
    missedTranscriptHandler = null;
    missedTranscriptPending = undefined;
  };
}

export function isMissedTranscriptPending(sessionId: string | undefined) {
  return sessionId !== undefined && missedTranscriptPending?.(sessionId) === true;
}

/** Output missed while hidden or disconnected can still arrive until this is called with `false`. */
export function setMissedTranscriptPending(sessionId: string, pending: boolean) {
  missedTranscriptHandler?.(sessionId, pending);
}

export function registerTranscriptSyncHandler(handler: (sessionId: string) => void) {
  transcriptSyncHandler = handler;
  return () => {
    if (transcriptSyncHandler === handler) transcriptSyncHandler = null;
  };
}

/** Called while the rows still show the transcript that the next synchronous update replaces. */
export function prepareForTranscriptSync(sessionId: string) {
  transcriptSyncHandler?.(sessionId);
}

export function registerQueuedMessageRemovalHandler(handler: QueuedMessageRemovalHandler) {
  queuedMessageRemovalHandler = handler;
  return () => {
    if (queuedMessageRemovalHandler === handler) queuedMessageRemovalHandler = null;
  };
}

export function prepareForQueuedMessageRemoval(queuedMessageId: string) {
  queuedMessageRemovalHandler?.(queuedMessageId);
}

export function registerPermissionRemovalHandler(handler: PermissionRemovalHandler) {
  permissionRemovalHandler = handler;
  return () => {
    if (permissionRemovalHandler === handler) permissionRemovalHandler = null;
  };
}

export function prepareForPermissionRemoval(
  permissionId: string,
  removeGroup: boolean,
  rejected?: boolean
) {
  // A reply event can win the race with the HTTP acknowledgement, or omit the decision.
  permissionRemovalHandler?.(
    permissionId,
    shouldRemovePermissionGroup(permissionId, removeGroup),
    rejected ?? permissionRemovalIntents.get(permissionId)?.reply === 'reject'
  );
}

export function shouldRemovePermissionGroup(permissionId: string, removeGroup: boolean) {
  return removeGroup || permissionRemovalIntents.get(permissionId)?.reply === 'always';
}

export function registerPermissionRemovalIntent(
  permissionIds: readonly string[],
  reply: PermissionReply
) {
  const token = {};
  for (const permissionId of permissionIds) {
    permissionRemovalIntents.set(permissionId, { reply, token });
  }
  return () => {
    for (const permissionId of permissionIds) {
      if (permissionRemovalIntents.get(permissionId)?.token === token) {
        permissionRemovalIntents.delete(permissionId);
      }
    }
  };
}
