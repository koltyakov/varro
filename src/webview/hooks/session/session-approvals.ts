import type { QuestionAnswer, PermissionMode } from '../../../shared/protocol';
import { registerPermissionRemovalIntent } from '../../lib/message-list-layout';
import type { Permission, QuestionRequest, Session } from '../../types';

type PermissionResponse = 'once' | 'always' | 'reject';
type PermissionResponseTarget = { id: string; sessionID: string };
type PermissionReplyOptions = { message?: string };
type PermissionResponseOptions = {
  rethrow?: boolean;
  /** Rejection feedback for the agent; only manual rejections carry it. */
  message?: string;
  groupMembers?: PermissionResponseTarget[];
  onResolved?(permissionId: string): void;
  automatic?: boolean;
  permissionAutomationLease?: number;
};
type PermissionModeFreshness = {
  isSessionCurrent(): boolean;
  isDraftCurrent(): boolean;
  applyOptimistic?: boolean;
  getConfirmedMode?(): PermissionMode;
  onConfirmed?(session: Session): boolean | void;
};

function isMissingPermissionRequestError<T>(error: T): boolean {
  return error instanceof Error && /^404\b.*permission request not found/i.test(error.message);
}

function applyPermissionModeSelection(
  deps: {
    setPermissionModeForSession(sessionId: string | null | undefined, mode: PermissionMode): void;
    setDraftPermissionMode(mode: PermissionMode): void;
    saveProjectPermissionMode(mode: PermissionMode): void;
  },
  sessionId: string | null | undefined,
  mode: PermissionMode
) {
  deps.setPermissionModeForSession(sessionId, mode);
  deps.setDraftPermissionMode(mode);
  deps.saveProjectPermissionMode(mode);
}

export async function respondPermissionWithDependencies(
  deps: {
    respondPermission(
      sessionId: string,
      permissionId: string,
      response: PermissionResponse,
      options?: PermissionReplyOptions
    ): Promise<void | boolean | object>;
    removePermission(permissionId: string, options?: { removeGroup?: boolean }): void;
    setError(message: string): void;
  },
  sessionId: string,
  permissionId: string,
  response: PermissionResponse,
  options?: PermissionResponseOptions
) {
  try {
    const targets =
      response === 'reject' && options?.groupMembers?.length
        ? options.groupMembers
        : [{ id: permissionId, sessionID: sessionId }];
    const message = response === 'reject' ? options?.message?.trim() : undefined;
    // Keep the prompt busy through the last reply, but retire each confirmed ID immediately.
    const results = await Promise.allSettled(
      targets.map(async ({ id, sessionID }) => {
        const ids =
          response === 'always' && options?.groupMembers?.length
            ? options.groupMembers.map((member) => member.id)
            : [id];
        const release = options?.automatic
          ? undefined
          : registerPermissionRemovalIntent(ids, response);
        const removal = { removeGroup: response === 'always' };
        try {
          await (message
            ? deps.respondPermission(sessionID, id, response, { message })
            : deps.respondPermission(sessionID, id, response));
          deps.removePermission(id, removal);
        } catch (err) {
          if (!isMissingPermissionRequestError(err)) throw err;
          // A 404 resolves the pending ID but does not confirm the user's decision.
          release?.();
          deps.removePermission(id, removal);
        } finally {
          release?.();
        }
        options?.onResolved?.(id);
      })
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  } catch (err) {
    // A rejected automation lease leaves recovery to the current owner. Keep the
    // request pending and rethrow for fallback handling without a chat-wide popup.
    const ownershipChanged =
      options?.automatic &&
      err instanceof Error &&
      err.message === 'Permission automation ownership changed';
    if (!ownershipChanged) {
      deps.setError(err instanceof Error ? err.message : 'Failed to respond to permission');
    }
    if (options?.rethrow) {
      throw err;
    }
  }
}

export async function respondQuestionWithDependencies(
  deps: {
    replyQuestion(requestId: string, answers: QuestionAnswer): Promise<void | boolean | object>;
    beginQuestionResponse(requestId: string): number | undefined;
    cancelQuestionResponse(requestId: string, expectedGeneration?: number): boolean;
    removeResolvedQuestion(requestId: string, expectedGeneration?: number): boolean;
    setError(message: string): void;
  },
  requestId: string,
  answers: QuestionAnswer,
  options?: { rethrow?: boolean }
) {
  const responseGeneration = deps.beginQuestionResponse(requestId);
  try {
    await deps.replyQuestion(requestId, answers);
    deps.removeResolvedQuestion(requestId, responseGeneration);
  } catch (err) {
    if (!deps.cancelQuestionResponse(requestId, responseGeneration)) return;
    deps.setError(err instanceof Error ? err.message : 'Failed to answer question');
    if (options?.rethrow) throw err;
  }
}

export async function rejectQuestionWithDependencies(
  deps: {
    rejectQuestion(requestId: string): Promise<void | boolean | object>;
    beginQuestionResponse(requestId: string): number | undefined;
    cancelQuestionResponse(requestId: string, expectedGeneration?: number): boolean;
    removeResolvedQuestion(requestId: string, expectedGeneration?: number): boolean;
    setError(message: string): void;
  },
  requestId: string,
  options?: { rethrow?: boolean }
) {
  const responseGeneration = deps.beginQuestionResponse(requestId);
  try {
    await deps.rejectQuestion(requestId);
    deps.removeResolvedQuestion(requestId, responseGeneration);
  } catch (err) {
    if (!deps.cancelQuestionResponse(requestId, responseGeneration)) return;
    deps.setError(err instanceof Error ? err.message : 'Failed to reject question');
    if (options?.rethrow) throw err;
  }
}

export async function autoApprovePermissionsForSessionWithDependencies(
  deps: {
    respondPermission(
      sessionId: string,
      permissionId: string,
      response: PermissionResponse,
      options?: { rethrow?: boolean }
    ): Promise<void | boolean | object>;
  },
  permissions: Permission[]
) {
  await Promise.all(
    permissions
      .filter(
        (permission) => permission.metadata?.required !== true && !permission.recoveredIncomplete
      )
      .map((permission) =>
        deps.respondPermission(permission.sessionID, permission.id, 'once').catch(() => {})
      )
  );
}

export async function updatePermissionModeForSessionWithDependencies(
  deps: {
    getPermissionModeForSession(sessionId: string | null | undefined): PermissionMode;
    getDraftPermissionMode(): PermissionMode;
    setPermissionModeForSession(sessionId: string | null | undefined, mode: PermissionMode): void;
    setDraftPermissionMode(mode: PermissionMode): void;
    saveProjectPermissionMode(mode: PermissionMode): void;
    updateSessionPermission(
      sessionId: string,
      mode: PermissionMode,
      input: { permission: Session['permission'] }
    ): Promise<Session>;
    upsertSession(session: Session): void;
    setError(message: string): void;
    getPermissionsForSession(sessionId: string): Permission[];
    autoApprovePermissionsForSession(permissions: Permission[]): Promise<void | boolean | object>;
    syncPendingPermissions?(): Promise<void | boolean | object>;
  },
  mode: PermissionMode,
  permissionRules: Session['permission'],
  sessionId: string | null | undefined,
  freshness: PermissionModeFreshness = {
    isSessionCurrent: () => true,
    isDraftCurrent: () => true,
  }
) {
  const previousMode = deps.getPermissionModeForSession(sessionId);
  const previousDraft = deps.getDraftPermissionMode();
  if (freshness.applyOptimistic !== false) applyPermissionModeSelection(deps, sessionId, mode);
  if (!sessionId) return;

  try {
    const session = await deps.updateSessionPermission(sessionId, mode, {
      permission: permissionRules,
    });
    if (freshness.onConfirmed?.(session) === false) return;
    if (!freshness.isSessionCurrent()) return;
    deps.upsertSession(session);
  } catch (err) {
    const sessionCurrent = freshness.isSessionCurrent();
    const draftCurrent = freshness.isDraftCurrent();
    if (!sessionCurrent && !draftCurrent) return;
    const confirmedMode = freshness.getConfirmedMode?.();
    if (sessionCurrent) {
      deps.setPermissionModeForSession(sessionId, confirmedMode ?? previousMode);
    }
    if (draftCurrent) {
      const rollbackMode = confirmedMode ?? previousDraft;
      deps.setDraftPermissionMode(rollbackMode);
      deps.saveProjectPermissionMode(rollbackMode);
    }
    deps.setError(err instanceof Error ? err.message : 'Failed to update permissions');
    return;
  }

  if (mode === 'full') {
    if (!freshness.isSessionCurrent()) return;
    await deps.autoApprovePermissionsForSession(deps.getPermissionsForSession(sessionId));
    if (!freshness.isSessionCurrent()) return;
    await deps.syncPendingPermissions?.();
    return;
  }
  if (mode === 'auto') {
    if (!freshness.isSessionCurrent()) return;
    await deps.syncPendingPermissions?.();
  }
}

export function getQuestionById(questions: QuestionRequest[], requestId: string) {
  return questions.find((question) => question.id === requestId) || null;
}

type SessionApprovalDependencies = {
  respondRemotePermission(
    sessionId: string,
    permissionId: string,
    response: PermissionResponse,
    options?: PermissionReplyOptions
  ): Promise<void | boolean | object>;
  respondAutomaticPermission?(
    sessionId: string,
    permissionId: string,
    response: PermissionResponse,
    lease?: number
  ): Promise<void | boolean | object>;
  canAutomatePermissions?(): boolean;
  removePermission(permissionId: string, options?: { removeGroup?: boolean }): void;
  setError(message: string): void;
  replyQuestion(requestId: string, answers: QuestionAnswer): Promise<void | boolean | object>;
  beginQuestionResponse(requestId: string): number | undefined;
  cancelQuestionResponse(requestId: string, expectedGeneration?: number): boolean;
  removeResolvedQuestion(requestId: string, expectedGeneration?: number): boolean;
  rejectRemoteQuestion(requestId: string): Promise<void | boolean | object>;
  getPermissionModeForSession(sessionId: string | null | undefined): PermissionMode;
  getDraftPermissionMode(): PermissionMode;
  setPermissionModeForSession(sessionId: string | null | undefined, mode: PermissionMode): void;
  setDraftPermissionMode(mode: PermissionMode): void;
  saveProjectPermissionMode(mode: PermissionMode): void;
  updateSessionPermission(
    sessionId: string,
    mode: PermissionMode,
    input: { permission: Session['permission'] }
  ): Promise<Session>;
  upsertSession(session: Session): void;
  getPermissionsForSession(sessionId: string): Permission[];
  syncPendingPermissions?(): Promise<void | boolean | object>;
  setPendingSessionPermissionMode?(
    sessionId: string,
    mode: PermissionMode | null,
    generation?: number,
    outcome?: 'confirmed'
  ): number | null;
};

type PermissionModeQueue = {
  confirmedMode: PermissionMode;
  pending: number;
  tail: Promise<void | boolean | object>;
};

export class SessionApprovalOperations {
  private nextPermissionModeGeneration = 0;
  private draftPermissionModeGeneration = 0;
  private readonly permissionModeGenerationBySession = new Map<string, number>();
  private readonly permissionModeQueues = new Map<string, PermissionModeQueue>();

  constructor(private readonly deps: SessionApprovalDependencies) {}

  readonly respondPermission = async (
    sessionId: string,
    permissionId: string,
    response: PermissionResponse,
    options?: PermissionResponseOptions
  ) => {
    await respondPermissionWithDependencies(
      {
        respondPermission: options?.automatic
          ? (targetSessionId, targetPermissionId, targetResponse) =>
              this.deps.respondAutomaticPermission
                ? this.deps.respondAutomaticPermission(
                    targetSessionId,
                    targetPermissionId,
                    targetResponse,
                    options.permissionAutomationLease
                  )
                : this.deps.respondRemotePermission(
                    targetSessionId,
                    targetPermissionId,
                    targetResponse
                  )
          : this.deps.respondRemotePermission,
        removePermission: this.deps.removePermission,
        setError: this.deps.setError,
      },
      sessionId,
      permissionId,
      response,
      options
    );
  };

  readonly respondQuestion = async (
    requestId: string,
    answers: QuestionAnswer,
    options?: { rethrow?: boolean }
  ) => {
    await respondQuestionWithDependencies(this.deps, requestId, answers, options);
  };

  readonly rejectQuestion = async (requestId: string, options?: { rethrow?: boolean }) => {
    await rejectQuestionWithDependencies(
      {
        ...this.deps,
        rejectQuestion: this.deps.rejectRemoteQuestion,
      },
      requestId,
      options
    );
  };

  readonly autoApprovePermissionsForSession = async (permissions: Permission[]) => {
    if (this.deps.canAutomatePermissions?.() === false) return;
    await autoApprovePermissionsForSessionWithDependencies(
      {
        respondPermission: (sessionId, permissionId, response, options) =>
          this.respondPermission(sessionId, permissionId, response, {
            ...options,
            automatic: true,
          }),
      },
      permissions
    );
  };

  readonly updatePermissionModeForSession = async (
    mode: PermissionMode,
    permissionRules: Session['permission'],
    sessionId: string | null | undefined
  ) => {
    const generation = ++this.nextPermissionModeGeneration;
    const sessionKey = sessionId ?? '';
    if (sessionId) this.permissionModeGenerationBySession.set(sessionKey, generation);
    this.draftPermissionModeGeneration = generation;
    const queue = sessionId
      ? (this.permissionModeQueues.get(sessionId) ?? {
          confirmedMode: this.deps.getPermissionModeForSession(sessionId),
          pending: 0,
          tail: Promise.resolve(),
        })
      : null;
    if (sessionId && queue) this.permissionModeQueues.set(sessionId, queue);

    const pendingGeneration =
      sessionId && queue ? this.deps.setPendingSessionPermissionMode?.(sessionId, mode) : undefined;
    applyPermissionModeSelection(this.deps, sessionId, mode);
    if (!sessionId || !queue) return;

    queue.pending += 1;
    let pendingCleared = false;
    const request = queue.tail.then(() =>
      updatePermissionModeForSessionWithDependencies(
        {
          ...this.deps,
          autoApprovePermissionsForSession: this.autoApprovePermissionsForSession,
        },
        mode,
        permissionRules,
        sessionId,
        {
          applyOptimistic: false,
          isSessionCurrent: () =>
            this.permissionModeGenerationBySession.get(sessionKey) === generation,
          isDraftCurrent: () => this.draftPermissionModeGeneration === generation,
          getConfirmedMode: () => queue.confirmedMode,
          onConfirmed: () => {
            queue.confirmedMode = mode;
            if (this.permissionModeGenerationBySession.get(sessionKey) !== generation) return false;
            pendingCleared = true;
            if (pendingGeneration != null) {
              return (
                this.deps.setPendingSessionPermissionMode?.(
                  sessionId,
                  null,
                  pendingGeneration,
                  'confirmed'
                ) === pendingGeneration
              );
            }
            this.deps.setPermissionModeForSession(sessionId, mode);
            return true;
          },
        }
      )
    );
    queue.tail = request.catch(() => {});
    try {
      await request;
    } finally {
      queue.pending -= 1;
      if (
        !pendingCleared &&
        this.permissionModeGenerationBySession.get(sessionKey) === generation
      ) {
        this.deps.setPendingSessionPermissionMode?.(
          sessionId,
          null,
          pendingGeneration ?? undefined
        );
      }
      if (queue.pending === 0 && this.permissionModeQueues.get(sessionId) === queue) {
        this.permissionModeQueues.delete(sessionId);
        if (this.permissionModeGenerationBySession.get(sessionKey) === generation) {
          this.permissionModeGenerationBySession.delete(sessionKey);
        }
      }
    }
  };
}
