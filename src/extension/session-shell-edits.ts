/* oxlint-disable anti-slop/no-unknown-parameters -- Session histories are untrusted records and are validated here. */
import type { SessionStepFile } from '../shared/protocol';
import { isStepFilesTool } from '../shared/tool-normalization';
import { asRecord, isNumber, isString } from '../shared/type-utils';
import { readSnapshotChanges } from './session-step-files';
import { readStepFilePaths, readStepSnapshot, type StepSnapshot } from './step-files-summary';

type CheckoutEdits = {
  paths: Set<string>;
  /** The trees before the first edit and after the last one. */
  snapshot?: StepSnapshot;
  from: number;
  through: number;
};

/**
 * Returns the files that shell commands changed in a session and its subagents, which no edit tool
 * reports. It uses the transcript's step files, so files that other chats changed meanwhile are left
 * out. Line counts are the net change, and files without one were restored.
 */
export async function readShellEdits(
  histories: readonly unknown[],
  dataDirectory?: string | null
): Promise<SessionStepFile[]> {
  const edits = new Map<string, CheckoutEdits>();
  for (const history of histories) {
    for (const message of Array.isArray(history) ? history : []) {
      const parts = asRecord(message)?.parts;
      for (const part of Array.isArray(parts) ? parts : []) collectStepFiles(part, edits);
    }
  }
  const files = await Promise.all(
    [...edits.values()].map(async ({ paths, snapshot }): Promise<SessionStepFile[]> => {
      const changes = snapshot && (await readSnapshotChanges(snapshot, [...paths], dataDirectory));
      return changes || [...paths].map((path) => ({ path }));
    })
  );
  return files.flat();
}

function collectStepFiles(value: unknown, edits: Map<string, CheckoutEdits>) {
  const part = asRecord(value);
  if (!isString(part?.tool) || !isStepFilesTool(part.tool)) return;
  const state = asRecord(part.state);
  const stepFiles = asRecord(asRecord(state?.metadata)?.stepFiles);
  const matched = readStepFilePaths(stepFiles?.matched);
  if (matched.length === 0) return;
  const completed = asRecord(state?.time)?.end;
  const snapshot = isNumber(completed) ? readStepSnapshot(stepFiles?.snapshot) : null;
  const key = snapshot ? `${snapshot.projectID ?? ''}\0${snapshot.checkout}` : '';
  let checkout = edits.get(key);
  if (!checkout) {
    checkout = { paths: new Set(), from: Infinity, through: -Infinity };
    edits.set(key, checkout);
  }
  for (const path of matched) checkout.paths.add(path);
  if (!snapshot || !isNumber(completed)) return;
  const { start, end } = checkout.snapshot ?? snapshot;
  checkout.snapshot = {
    ...snapshot,
    start: completed < checkout.from ? snapshot.start : start,
    end: completed >= checkout.through ? snapshot.end : end,
  };
  checkout.from = Math.min(checkout.from, completed);
  checkout.through = Math.max(checkout.through, completed);
}
