import type {
  ChatModelSelection,
  ClipboardImageSnapshot,
  DroppedFile,
  EditorDiagnostic,
  InlineProblemAttachment,
  QueuedContextSnapshot,
} from '../../shared/protocol';
import type { NativePdfAttachment } from '../../shared/native-pdf';

export type SelectedModel = ChatModelSelection;
export type SessionSelectionOptions = {
  /** `attended` marks the chat only while someone is looking, for chats opened automatically. */
  markSeen?: boolean | 'attended';
  selectedModel?: SelectedModel;
  directory?: string;
  reportActivationError?: boolean;
  /** Required startup restoration must distinguish a failed read from an unavailable session. */
  throwOnLoadFailure?: boolean;
  /** Startup restores history without gating the whole chat on MCP connections. */
  waitForMcpSync?: boolean;
  /** Refresh the selected session without clearing its transcript or moving its scroll anchor. */
  preserveTranscript?: boolean;
};
export type ModelVariantSelections = Record<string, string | null>;

export type SessionSelectedAgents = Record<string, string>;
export type SessionSelectedModels = Record<string, SelectedModel>;
export type SessionSelectedMcps = Record<string, string[]>;

export interface QueuedMessage {
  id: string;
  ownerViewId?: string;
  messageId?: string;
  sessionId: string;
  text: string;
  followupTitle?: string;
  agent?: string;
  paused?: boolean;
  heldAt?: number;
  droppedFiles?: DroppedFile[];
  clipboardImages?: ClipboardImage[];
  nativePdfs?: NativePdfAttachment[];
  terminalSelection?: { text: string; terminalName: string } | null;
  attachedDiagnostics?: AttachedDiagnostics | null;
  inlineProblems?: InlineProblemAttachment[];
  queuedContext?: QueuedContextSnapshot;
}

export type { NativePdfAttachment };

export interface AttachedDiagnostics {
  diagnostics: EditorDiagnostic[];
  total: number;
  inline?: boolean;
}

export type ClipboardImage = ClipboardImageSnapshot;
