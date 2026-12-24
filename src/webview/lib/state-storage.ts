import { BrowserPersistence } from './browser-persistence';

export const STORAGE_KEYS = {
  selectedAgent: 'varro.selectedAgent',
  sessionSelectedAgents: 'varro.sessionSelectedAgents',
  skippedPlanSessions: 'varro.skippedPlanSessions',
  planHandoffs: 'varro.planHandoffs',
  selectedModel: 'varro.selectedModel',
  lastSelectedModel: 'varro.lastSelectedModel',
  sessionSelectedModels: 'varro.sessionSelectedModels',
  modelVariantSelections: 'varro.modelVariantSelections',
  providerOrder: 'varro.providerOrder',
  providersConnected: 'varro.providersConnected',
  providerLimitPins: 'varro.providerLimitPins',
  quotaWarningDismissals: 'varro.quotaWarningDismissals',
  resetWarningDismissals: 'varro.resetWarningDismissals',
  codexLoginWarningDismissal: 'varro.codexLoginWarningDismissal',
  v1MigrationWarningDismissal: 'varro.v1MigrationWarningDismissal',
  modelOrder: 'varro.modelOrder',
  draftPermissionMode: 'varro.draftPermissionMode',
  sessionPermissionModes: 'varro.sessionPermissionModes',
  sessionSelectedMcps: 'varro.sessionSelectedMcps',
  projectPermissionModes: 'varro.projectPermissionModes',
  projectCurrentDocumentEnabled: 'varro.projectCurrentDocumentEnabled',
  projectIssuesEnabled: 'varro.projectIssuesEnabled',
  hiddenProviders: 'varro.hiddenProviders',
  hiddenModels: 'varro.hiddenModels',
  addedModels: 'varro.addedModels',
  removedModels: 'varro.removedModels',
  pinnedModels: 'varro.pinnedModels',
  pinnedAgents: 'varro.pinnedAgents',
  modelDisplayNames: 'varro.modelDisplayNames',
  modelPickerOpened: 'varro.modelPickerOpened',
  lastSeenSessions: 'varro.lastSeenSessions',
  completedSessionResponses: 'varro.completedSessionResponses',
  interruptedSessionResponses: 'varro.interruptedSessionResponses',
  unsharedSessions: 'varro.unsharedSessions',
  queuedMessages: 'varro.queuedMessages',
  queuedMessageEdit: 'varro.queuedMessageEdit',
  inputDraft: 'varro.inputDraft',
  nativeFormDrafts: 'varro.nativeFormDrafts.v1',
  rejectedToolCalls: 'varro.rejectedToolCalls.v1',
  inputDraftFiles: 'varro.inputDraftFiles',
  inputDraftProblems: 'varro.inputDraftProblems',
  unconfirmedSend: 'varro.unconfirmedSend',
  lastActiveSessionId: 'varro.lastActiveSessionId',
  lastOpenedView: 'varro.lastOpenedView',
  editorViewId: 'varro.editorViewId',
  workspacePath: 'varro.workspacePath',
  manualWorkspaceSelection: 'varro.manualWorkspaceSelection',
  showThinking: 'varro.showThinking',
  expandedWorktreeGroups: 'varro.expandedWorktreeGroups',
  todoListCollapsed: 'varro.todoListCollapsed',
  skillSettingsHideDisabled: 'varro.skillSettingsHideDisabled',
  skillSettingsHidden: 'varro.skillSettingsHidden',
  mcpSettingsHideDisabled: 'varro.mcpSettingsHideDisabled',
  mcpSettingsHidden: 'varro.mcpSettingsHidden',
  starterHintsDismissed: 'varro.starterHintsDismissed',
  typingSplashesDisabled: 'varro.typingSplashesDisabled',
} as const;

const browserPersistence = new BrowserPersistence();

export function readStored<T>(key: string): T | null {
  return browserPersistence.get<T>(key) ?? null;
}

export function writeStored<T>(key: string, value: T) {
  if (value === null || value === undefined) {
    browserPersistence.remove(key);
    return;
  }
  browserPersistence.set(key, value);
}
