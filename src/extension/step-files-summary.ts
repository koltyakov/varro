/* oxlint-disable anti-slop/no-unknown-parameters -- Step-file metadata comes from projected server records and is validated here. */
import { asRecord, isString, type UnknownRecord } from '../shared/type-utils';

/** Where one step's snapshots are. The host reads it and never sends it to the webview. */
export type StepSnapshot = { projectID?: string; checkout: string; start: string; end: string };

export function readStepFilePaths(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item) => {
        const path = asRecord(item)?.path;
        return isString(path) ? [path] : [];
      })
    : [];
}

export function readStepSnapshot(value: unknown): StepSnapshot | null {
  const snapshot = asRecord(value);
  if (!isString(snapshot?.checkout) || !isString(snapshot.start) || !isString(snapshot.end))
    return null;
  return {
    projectID: isString(snapshot.projectID) ? snapshot.projectID : undefined,
    checkout: snapshot.checkout,
    start: snapshot.start,
    end: snapshot.end,
  };
}

export function withStepFiles(part: UnknownRecord, stepFiles: UnknownRecord): UnknownRecord {
  const state = asRecord(part.state) ?? {};
  return { ...part, state: { ...state, metadata: { ...asRecord(state.metadata), stepFiles } } };
}

/**
 * The transcript keeps only the paths. Details read the step's snapshots when they are shown, so a
 * step without them has nothing to load.
 */
export function projectStepFilesSummary(part: UnknownRecord, deferred: string): UnknownRecord {
  const { snapshot, ...stepFiles } =
    asRecord(asRecord(asRecord(part.state)?.metadata)?.stepFiles) ?? {};
  const summary = withStepFiles(part, {
    ...stepFiles,
    matched: readStepFilePaths(stepFiles.matched).map((path) => ({ path })),
    others: readStepFilePaths(stepFiles.others).map((path) => ({ path })),
  });
  return readStepSnapshot(snapshot) ? { ...summary, deferred } : summary;
}
