import {
  setShowMcpSettings,
  setShowModels,
  setShowPermissionSettings,
  setShowSkillSettings,
} from './state';

/** Returns true when it took over `leave`, to run or drop once the user decides. */
type LeaveGuard = (leave: () => void) => boolean;

let leaveGuard: LeaveGuard | undefined;

/** Lets the open settings panel ask about unsaved edits first. Returns a function that removes it. */
export function guardSettingsPanel(guard: LeaveGuard): () => void {
  leaveGuard = guard;
  return () => {
    if (leaveGuard === guard) leaveGuard = undefined;
  };
}

/** Runs `leave` now, or after the user decides what to do with unsaved edits. */
export function leaveSettingsPanel(leave: () => void): void {
  if (!leaveGuard?.(leave)) leave();
}

/** Closes every panel that covers the chat. */
export function closeSettingsPanels(): void {
  setShowModels(false);
  setShowPermissionSettings(false);
  setShowSkillSettings(false);
  setShowMcpSettings(false);
}
