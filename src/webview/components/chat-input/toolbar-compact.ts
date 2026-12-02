import type { ProviderLimitStatus } from '../../../shared/protocol';

export type ToolbarControl =
  | 'permission'
  | 'mic'
  | 'attachments'
  | 'send'
  | 'reasoning'
  | 'agent'
  | 'stop'
  | 'context';
export type ToolbarCompactMode =
  | 'full'
  | 'hide-inactive-mic'
  | 'compact-provider-limit'
  | 'compact-stop'
  | 'compact-agent'
  | 'compact-reasoning'
  | 'hide-provider-icon'
  | 'truncate-model'
  | 'hide-permission'
  | 'hide-mic'
  | 'hide-attachments'
  | 'hide-send'
  | 'hide-reasoning'
  | 'hide-agent'
  | 'hide-stop'
  | 'hide-context'
  | 'tight';

const TOOLBAR_HIDE_ORDER: ToolbarControl[] = [
  'permission',
  'mic',
  'attachments',
  'send',
  'reasoning',
  'agent',
  'stop',
  'context',
];

export const TOOLBAR_COMPACT_MODES: ToolbarCompactMode[] = [
  'full',
  'hide-inactive-mic',
  'compact-provider-limit',
  'compact-stop',
  'compact-agent',
  'compact-reasoning',
  'hide-provider-icon',
  'truncate-model',
  'hide-permission',
  'hide-mic',
  'hide-attachments',
  'hide-send',
  'hide-reasoning',
  'hide-agent',
  'hide-stop',
  'hide-context',
  'tight',
];

// How many controls from the front of TOOLBAR_HIDE_ORDER each mode hides.
const HIDDEN_CONTROL_COUNT: Partial<Record<ToolbarCompactMode, number>> = {
  'hide-permission': 1,
  'hide-mic': 2,
  'hide-attachments': 3,
  'hide-send': 4,
  'hide-reasoning': 5,
  'hide-agent': 6,
  'hide-stop': 7,
  'hide-context': 8,
  tight: 8,
};

export function isToolbarControlHidden(mode: ToolbarCompactMode, control: ToolbarControl) {
  const hiddenControlCount = HIDDEN_CONTROL_COUNT[mode] ?? 0;
  const hiddenControlIndex = TOOLBAR_HIDE_ORDER.indexOf(control);
  return hiddenControlIndex !== -1 && hiddenControlIndex < hiddenControlCount;
}

export function isToolbarControlCompacted(
  mode: ToolbarCompactMode,
  control: 'agent' | 'reasoning' | 'stop'
) {
  if (control === 'agent') return hasReachedMode(mode, 'compact-agent');
  if (control === 'reasoning') return hasReachedMode(mode, 'compact-reasoning');
  return hasReachedMode(mode, 'compact-provider-limit');
}

function hasReachedMode(mode: ToolbarCompactMode, threshold: ToolbarCompactMode) {
  return TOOLBAR_COMPACT_MODES.indexOf(mode) >= TOOLBAR_COMPACT_MODES.indexOf(threshold);
}

/** A mic whose dictation app is not running cannot be used, so it is the first thing to go. */
export function isToolbarInactiveMicHidden(mode: ToolbarCompactMode) {
  return hasReachedMode(mode, 'hide-inactive-mic');
}

export function isToolbarProviderIconHidden(mode: ToolbarCompactMode) {
  return hasReachedMode(mode, 'hide-provider-icon');
}

export function canToolbarModelEllipsize(mode: ToolbarCompactMode) {
  return hasReachedMode(mode, 'truncate-model');
}

export function filterCompactProviderLimitForModel(
  limit: ProviderLimitStatus | null | undefined,
  modelID: string | null | undefined,
  modelName: string | null | undefined
): ProviderLimitStatus | null {
  if (!limit || limit.status !== 'available') return limit ?? null;

  const isSparkModel = isCodexSparkModelLabel(modelID) || isCodexSparkModelLabel(modelName);
  const windows = limit.windows.filter((window) => {
    const isSparkWindow = window.id.toLowerCase().includes('spark');
    return isSparkModel ? isSparkWindow : !isSparkWindow;
  });

  return {
    ...limit,
    windows,
  };
}

function isCodexSparkModelLabel(value: string | null | undefined) {
  const normalized = value?.toLowerCase() ?? '';
  return normalized.includes('codex') && normalized.includes('spark');
}
