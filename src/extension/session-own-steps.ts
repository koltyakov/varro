import type { SessionStepFile, SessionStepFiles } from '../shared/protocol';
import { normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { selectVisibleRecords, type SessionStepRecord } from './session-step-files';

const OWN_STEPS_LIMIT = 100;

/**
 * Names the root's steps that recorded each file without a net change. The panel can then tell
 * whether the root's own edits are the whole change. Files that a subagent also recorded, and
 * results with missing history, get no steps. Rewound steps and their subagents are not part of the
 * result, so they do not count here either.
 */
export function addOwnSteps(
  rootID: string,
  records: readonly SessionStepRecord[],
  result: SessionStepFiles
): SessionStepFiles {
  if (result.truncated || result.files.every((file) => file.status)) return result;
  const own = new Map<string, Set<number>>();
  const shared = new Set<string>();
  for (const record of selectVisibleRecords(rootID, records).visible) {
    for (const { files = [], startedAt } of record.steps ?? []) {
      for (const file of files) {
        const identity = getIdentity(file);
        if (record.id !== rootID) {
          shared.add(identity);
          continue;
        }
        const steps = own.get(identity);
        if (steps) steps.add(startedAt);
        else own.set(identity, new Set([startedAt]));
      }
    }
  }
  return {
    ...result,
    files: result.files.map((file): SessionStepFile => {
      const identity = getIdentity(file.path);
      const steps = own.get(identity);
      return file.status || !steps || shared.has(identity) || steps.size > OWN_STEPS_LIMIT
        ? file
        : { ...file, ownSteps: [...steps] };
    }),
  };
}

function getIdentity(path: string) {
  return normalizeWorkspaceIdentity(path) ?? path;
}
