import type {
  BusySendMode,
  ChatMaxWidth,
  ComposerMaxWidth,
  DefaultChatOpenMode,
  DesktopSessionPaneSide,
  DraftScope,
  PermissionMode,
} from './protocol';
import type { RemoteImageMode } from './remote-images';

export const DEFAULT_PROVIDER_LIMIT_POLL_INTERVAL_SECONDS = 120;
export const PROVIDER_LIMIT_STALE_RETENTION_MS = 15 * 60_000;
/** Z.ai quota polls fail often, so its labelled last known value outlives every retry cooldown. */
export const ZAI_LIMIT_STALE_RETENTION_MS = 24 * 60 * 60_000;
/** Anthropic rate-limits its usage endpoint for hours, longer than the usual retention. */
export const CLAUDE_AGENT_LIMIT_STALE_RETENTION_MS = 24 * 60 * 60_000;
/** Frequent usage polls are what trigger that rate limit, so active sessions do not poll faster. */
export const CLAUDE_AGENT_LIMIT_POLL_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_RESET_WARNING_DAYS = 5;
/** Mirrors the contributed default of `varro.chat.cacheWarningTokens`. */
export const DEFAULT_PROMPT_CACHE_WARNING_TOKENS = 300_000;

export type ExtensionConfigState = {
  showFileDiffs?: boolean;
  expandThinking?: boolean;
  groupActiveEdits?: boolean;
  answerScrollGestures?: boolean;
  autoHideScrollbar?: boolean;
  showChangedFiles?: boolean;
  showAutoApproveDots?: boolean;
  busySendMode?: BusySendMode;
  draftScope?: DraftScope;
  remoteImages?: RemoteImageMode;
  promptCompletionModel?: string;
  followupsEnabled?: boolean;
  shellTitlesEnabled?: boolean;
  followupModel?: string;
  debugShowQuotaWarning?: boolean;
  debugResetWarningDays?: number;
  /** `0` disables the expired prompt-cache warning. */
  promptCacheWarningTokens?: number;
  autoAttachProblems?: boolean;
  autoAttachActiveFile?: boolean;
  defaultOpenMode?: DefaultChatOpenMode;
  desktopSessionPaneSide: DesktopSessionPaneSide;
  defaultPermissionMode: PermissionMode;
  chatMaxWidth?: ChatMaxWidth;
  composerMaxWidth?: ComposerMaxWidth;
  chatFontSize: number;
  chatEditorFontSize: number;
  chatFontFamily: string;
};

export type WebviewConfigUpdatePayload = Pick<
  ExtensionConfigState,
  | 'showFileDiffs'
  | 'expandThinking'
  | 'groupActiveEdits'
  | 'answerScrollGestures'
  | 'autoHideScrollbar'
  | 'showChangedFiles'
  | 'showAutoApproveDots'
  | 'busySendMode'
  | 'draftScope'
  | 'promptCompletionModel'
  | 'followupsEnabled'
  | 'shellTitlesEnabled'
  | 'followupModel'
  | 'debugShowQuotaWarning'
  | 'debugResetWarningDays'
  | 'promptCacheWarningTokens'
  | 'autoAttachProblems'
  | 'autoAttachActiveFile'
  | 'defaultOpenMode'
  | 'desktopSessionPaneSide'
> & { defaultPermissionMode?: PermissionMode };

export type ExtensionConfigSnapshot = WebviewConfigUpdatePayload &
  Pick<
    ExtensionConfigState,
    | 'defaultPermissionMode'
    | 'chatMaxWidth'
    | 'composerMaxWidth'
    | 'chatFontSize'
    | 'chatEditorFontSize'
    | 'chatFontFamily'
    | 'remoteImages'
  >;
