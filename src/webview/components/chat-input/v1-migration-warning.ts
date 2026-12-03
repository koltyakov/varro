import { createSignal } from 'solid-js';
import { isString } from '../../lib/runtime-values';
import { readStored, STORAGE_KEYS, writeStored } from '../../lib/state-storage';

const [dismissalVersion, setDismissalVersion] = createSignal(0);

/** Patch releases share a release line, so they do not bring a dismissed recommendation back. */
function releaseLine(version: string): string {
  return version.split('.').slice(0, 2).join('.');
}

/** Remembers the Varro `major.minor` release in which the v2 recommendation was dismissed. */
export const v1MigrationDismissal = {
  isDismissed(varroVersion: string): boolean {
    dismissalVersion();
    const stored = readStored<unknown>(STORAGE_KEYS.v1MigrationWarningDismissal);
    return isString(stored) && stored === releaseLine(varroVersion);
  },

  reload() {
    setDismissalVersion((version) => version + 1);
  },

  dismiss(varroVersion: string) {
    writeStored(STORAGE_KEYS.v1MigrationWarningDismissal, releaseLine(varroVersion));
    this.reload();
  },
};
