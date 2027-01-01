import type { Accessor, Setter } from 'solid-js';
import { createEffect, createMemo } from 'solid-js';
import {
  state,
  getProviderLimit,
  getSelectedMcpsForSession,
  getVisibleMcpNames,
  getActiveUsageLimitNotice,
} from '../../lib/state';
import { type MessageEditRequest } from '../../lib/message-edit-state';
import { formatProviderLimitTitle, getProviderLimitCompactBadges } from '../../lib/format';
import { createProviderLimitDisplay } from '../../lib/provider-limit-display';
import {
  deriveUsageLimitNotice,
  getExhaustedQuotaResetAt,
  getReportedQuotaResetAt,
  getSafeUsageLimitAction,
  getUsageLimitPresentation,
  isUsageLimitNoticeVisibleForModel,
  shouldDisplayUsageLimitNotice,
} from '../../lib/usage-limit';
import { getLatestAssistantMessageInfo } from './message-usage';
import { filterCompactProviderLimitForModel } from './toolbar-compact';
import { getLowQuotaWindows } from './provider-quota-warning';
import type { createContextUsage } from './context-usage';
import type { createComposerModel } from './composer-model';
import { getSessionTreeIdsForSession } from './composer-context';
import { getRecordedSubagentModel } from '../../hooks/routing-state';

interface QuotaOptions {
  currentModel: ReturnType<typeof createComposerModel>;
  usage: Pick<
    ReturnType<typeof createContextUsage>,
    'sessionsById' | 'currentSessionMessageEntries'
  >;
  showProviderLimitPopup: Accessor<boolean>;
  setShowProviderLimitPopup: Setter<boolean>;
  composerSessionId: () => string | null;
  composerEditingMessage: () => MessageEditRequest | null;
  composerSelectedAgent: () => string | null;
  composerHasActiveQuestion: () => boolean;
  composerHasActivePermission: () => boolean;
  isComposerBusy: Accessor<boolean>;
}
export function createComposerLimits(options: QuotaOptions) {
  const {
    showProviderLimitPopup,
    setShowProviderLimitPopup,
    composerSessionId,
    composerEditingMessage,
    composerSelectedAgent,
    composerHasActiveQuestion,
    composerHasActivePermission,
    isComposerBusy,
  } = options;
  const { currentModel } = options;
  const { sessionsById, currentSessionMessageEntries } = options.usage;

  const activeUsageLimit = createMemo(() => {
    const activeSessionId = composerSessionId();
    for (const sessionId of getSessionTreeIdsForSession(activeSessionId)) {
      void state.sessionUsageLimits[sessionId];
    }
    return getActiveUsageLimitNotice(activeSessionId);
  });
  const currentProviderLimit = createProviderLimitDisplay(() => {
    const current = currentModel();
    if (!current.providerID) return null;
    return getProviderLimit(current.providerID, current.modelID);
  });
  const currentCompactProviderLimit = createMemo(() => {
    const current = currentModel();
    return filterCompactProviderLimitForModel(
      currentProviderLimit(),
      current.modelID,
      current.modelName
    );
  });
  const currentProviderLimitBadges = createMemo(() =>
    getProviderLimitCompactBadges(currentCompactProviderLimit())
  );
  const showCurrentProviderLimit = createMemo(() => currentProviderLimitBadges().length > 0);

  const currentProviderLimitTitle = createMemo(() =>
    showCurrentProviderLimit() ? formatProviderLimitTitle(currentCompactProviderLimit()) : null
  );
  const availableMcpNames = createMemo(getVisibleMcpNames);
  const enabledMcpCount = createMemo(() => {
    const available = new Set(availableMcpNames());
    return (getSelectedMcpsForSession(composerSessionId()) ?? []).filter((name) =>
      available.has(name)
    ).length;
  });
  const showMcpControl = createMemo(() => availableMcpNames().length > 0);
  const activeLspNames = createMemo(() =>
    state.lspStatus
      .map((status) => status.name)
      .toSorted((left, right) => left.localeCompare(right))
  );
  createEffect(
    () => !showCurrentProviderLimit() && showProviderLimitPopup(),
    (close) => {
      if (close) {
        setShowProviderLimitPopup(false);
      }
    }
  );
  const failedQuota = createMemo(() => {
    const entry = currentSessionMessageEntries().at(-1);
    if (entry?.info.role !== 'assistant' || !entry.info.error) return null;
    const notice = deriveUsageLimitNotice({
      sessionID: entry.info.sessionID,
      status: null,
      messages: [entry],
    });
    return notice && getUsageLimitPresentation(notice).kind === 'quota' ? notice : null;
  });
  const visibleUsageLimit = createMemo(() => {
    const notice = activeUsageLimit() ?? failedQuota();
    const hasActiveAssistantContext = getLatestAssistantMessageInfo(state.messages) !== null;
    return notice &&
      shouldDisplayUsageLimitNotice(notice) &&
      isUsageLimitNoticeVisibleForModel(notice, currentModel(), hasActiveAssistantContext)
      ? notice
      : null;
  });
  const activeUsageLimitPresentation = createMemo(() => {
    const notice = visibleUsageLimit();
    return notice ? getUsageLimitPresentation(notice) : null;
  });
  const activeUsageLimitAction = createMemo(() =>
    getSafeUsageLimitAction(visibleUsageLimit()?.action)
  );
  const activeUsageLimitModelLabel = createMemo(() => {
    const notice = visibleUsageLimit();
    if (!notice) return null;
    const current = currentModel();
    // A session error names no model, so a failed subagent's notice needs its recorded one.
    const recorded =
      !notice.providerID && !notice.modelID && notice.sessionID
        ? getRecordedSubagentModel(sessionsById().get(notice.sessionID))
        : null;
    const { providerID, modelID } = recorded ?? notice;
    if (providerID && current.providerID && providerID !== current.providerID) {
      return modelID || providerID;
    }
    if (modelID && current.modelID && modelID !== current.modelID) {
      return modelID;
    }
    return current.modelName || modelID || null;
  });
  const stoppedQuota = () =>
    visibleUsageLimit()?.source !== 'status' && activeUsageLimitPresentation()?.kind === 'quota';
  const polledResetAt = createMemo(() => {
    if (!visibleUsageLimit()) return null;
    const model = currentModel();
    const windows = getLowQuotaWindows(currentProviderLimit(), model.modelID, model.modelName);
    return getExhaustedQuotaResetAt(windows, Date.now());
  });
  const stoppedReset = createMemo<{ messageId: string; resetAt: number } | null>((previous) => {
    const notice = failedQuota();
    if (!stoppedQuota() || !notice) return null;
    const messageId = currentSessionMessageEntries().at(-1)!.info.id;
    const reported = getReportedQuotaResetAt(notice.message);
    const limit = currentProviderLimit();
    // An unsuccessful refresh says nothing about the window that stopped this reply.
    const retained =
      (limit?.status !== 'available' || !limit.windows.length) && previous?.messageId === messageId
        ? previous.resetAt
        : 0;
    const resetAt = Math.max(polledResetAt() ?? 0, reported ?? 0, retained);
    if (resetAt <= Date.now()) return null;
    return {
      messageId,
      resetAt: Math.max(resetAt, notice.retryAt ?? 0, visibleUsageLimit()?.retryAt ?? 0),
    };
  });
  const activeUsageLimitResetAt = createMemo(() => {
    const notice = visibleUsageLimit();
    if (!notice) return null;
    if (stoppedQuota()) return stoppedReset()?.resetAt ?? null;
    return (
      Math.max(polledResetAt() ?? 0, notice.source === 'status' ? 0 : (notice.retryAt ?? 0)) || null
    );
  });
  const scheduledContinuation = createMemo(() =>
    state.quotaContinuations?.find((entry) => entry.sessionId === composerSessionId())
  );
  const quotaResetTurn = createMemo(() => {
    const notice = visibleUsageLimit();
    const resetAt = activeUsageLimitResetAt();
    const sessionId = composerSessionId();
    if (
      !sessionId ||
      !resetAt ||
      !notice ||
      !stoppedQuota() ||
      (notice.sessionID && notice.sessionID !== sessionId) ||
      isComposerBusy() ||
      composerEditingMessage() ||
      composerHasActivePermission() ||
      composerHasActiveQuestion()
    )
      return null;
    const info = currentSessionMessageEntries().at(-1)?.info;
    if (info?.role !== 'assistant' || !info.error) return null;
    const directory = sessionsById().get(sessionId)?.directory;
    const { providerID, modelID } = currentModel();
    const agent = composerSelectedAgent() || info.agent;
    if (
      !directory ||
      !agent ||
      !providerID ||
      !modelID ||
      (info.providerID && info.providerID !== providerID) ||
      (info.modelID && info.modelID !== modelID)
    )
      return null;
    return {
      sessionId,
      messageId: info.id,
      directory,
      resetAt,
      agent,
      model: { providerID, modelID, variant: info.variant ?? currentModel().variant ?? undefined },
    };
  });
  return {
    activeUsageLimit,
    currentProviderLimit,
    currentCompactProviderLimit,
    currentProviderLimitBadges,
    showCurrentProviderLimit,
    currentProviderLimitTitle,
    availableMcpNames,
    enabledMcpCount,
    showMcpControl,
    activeLspNames,
    visibleUsageLimit,
    activeUsageLimitPresentation,
    activeUsageLimitAction,
    activeUsageLimitModelLabel,
    stoppedQuota,
    activeUsageLimitResetAt,
    scheduledContinuation,
    quotaResetTurn,
  };
}
