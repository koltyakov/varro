/* oxlint-disable anti-slop/no-runtime-typeof -- Server, process, and extension API values are validated before state transitions. */
import {
  MINIMUM_SUPPORTED_OPENCODE_VERSION,
  MINIMUM_SUPPORTED_OPENCODE_V2_VERSION,
  OPENCODE_UPDATE_REQUIRED_PREFIX,
} from '../shared/opencode-compatibility';
import {
  getUpgradeCommand,
  OPENCODE_UPGRADE_COMMAND,
  type OpenCodeInstallMethod,
} from '../shared/opencode-install';
import { type ServerErrorBlockedBy, type ServerErrorDetail } from '../shared/protocol';
import { type UpgradeFailureReport } from './open-code-process';
import { compareVersions, extractVersion } from './server-utils';
import { openCodeApiVersion } from './opencode-connection';

export function isSupportedOpenCodeVersion(version: string | undefined): boolean {
  const normalized = typeof version === 'string' ? extractVersion(version) : null;
  return (
    normalized !== null &&
    openCodeApiVersion(normalized) !== null &&
    compareVersions(normalized, minimumVersion(normalized)) >= 0
  );
}

export function minimumVersion(version: string | undefined): string {
  return openCodeApiVersion(extractVersion(version ?? '') ?? '') === 2
    ? MINIMUM_SUPPORTED_OPENCODE_V2_VERSION
    : MINIMUM_SUPPORTED_OPENCODE_VERSION;
}

interface UpdateRequiredError {
  message: string;
  detail: ServerErrorDetail;
}

/**
 * Builds the message and the structured detail together so the two can never
 * disagree. The closing instruction is the important part: after an upgrade
 * has actually failed it must not recommend the command that just failed.
 */
export function createUpdateRequiredError(options: {
  observed: string;
  reason: string;
  blockedBy?: ServerErrorBlockedBy;
  settingId?: string;
  installMethod?: OpenCodeInstallMethod;
  failure?: UpgradeFailureReport;
}): UpdateRequiredError {
  const required = minimumVersion(options.observed);
  const summary = `${OPENCODE_UPDATE_REQUIRED_PREFIX} Varro requires OpenCode ${required} or newer, but ${options.observed}. ${options.reason}`;
  const installMethod = options.failure?.installMethod ?? options.installMethod;
  const suggestedCommand = installMethod
    ? getUpgradeCommand(
        installMethod,
        process.platform,
        openCodeApiVersion(required) === 2 ? '@opencode/cli' : 'opencode-ai'
      ) || OPENCODE_UPGRADE_COMMAND
    : OPENCODE_UPGRADE_COMMAND;
  const canSuggestCommand =
    !options.blockedBy ||
    options.blockedBy === 'auto-update-disabled' ||
    options.blockedBy === 'auto-start-disabled';
  let instruction = `Run "${suggestedCommand}", stop any running OpenCode server, then restart the Varro server.`;
  if (options.failure) {
    instruction = options.failure.guidance;
  } else {
    switch (options.blockedBy) {
      case 'active-sessions':
        instruction = 'Finish or close those sessions, then check again.';
        break;
      case 'auto-update-disabled':
        instruction = 'Enable varro.server.autoUpdate, then restart the Varro server.';
        break;
      case 'auto-start-disabled':
        instruction = 'Enable varro.server.autoStart, then restart the Varro server.';
        break;
      case 'foreign-owner':
        instruction =
          'Finish work in the other Varro window and close it before retrying from this window.';
        break;
      case 'verify-failed':
        instruction = 'Check the Varro output, then retry when the OpenCode server is responding.';
        break;
    }
  }

  const detail: ServerErrorDetail = {
    kind: options.failure
      ? 'update-failed'
      : options.blockedBy
        ? 'update-blocked'
        : 'update-required',
    required,
    observed: options.observed,
  };
  if (installMethod) detail.installMethod = installMethod;
  if (options.blockedBy) detail.blockedBy = options.blockedBy;
  if (options.settingId) detail.settingId = options.settingId;
  if (options.failure) {
    detail.cause = options.failure.cause;
    if (options.failure.suggestedCommand) {
      detail.suggestedCommand = options.failure.suggestedCommand;
    }
  } else if (canSuggestCommand) {
    detail.suggestedCommand = suggestedCommand;
  }
  return { message: `${summary} ${instruction}`, detail };
}
