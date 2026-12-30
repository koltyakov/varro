import { createEffect, createMemo, untrack } from 'solid-js';
import type { ProviderLimitStatus } from '../../../shared/protocol';
import { codexLoginWarningDismissal } from '../../lib/codex-login-warning';

/** Tracks whether the current OpenAI sign-in hides usage limits that a Codex sign-in would show. */
export function createCodexLoginWarning(readLimit: () => ProviderLimitStatus | null) {
  const connectionID = createMemo(() => {
    const limit = readLimit();
    return limit?.providerID === 'openai' && limit.status === 'unsupported'
      ? limit.codexLoginRequired?.connectionID
      : undefined;
  });
  createEffect(
    () => {
      const limit = readLimit();
      return {
        id: connectionID(),
        reset: limit?.providerID === 'openai' && limit.status !== 'error',
      };
    },
    ({ id, reset }) => {
      // Other composers may still have older snapshots. Storage changes must not
      // make them repeatedly overwrite each other's connection observations.
      untrack(() => {
        if (id) codexLoginWarningDismissal.observe(id);
        else if (reset) codexLoginWarningDismissal.reset();
      });
    }
  );
  const visible = createMemo(() => {
    const id = connectionID();
    const dismissal = codexLoginWarningDismissal.read();
    return !!id && !(dismissal?.connectionID === id && dismissal.dismissed);
  });

  return {
    visible,
    dismiss() {
      const id = connectionID();
      if (id) codexLoginWarningDismissal.dismiss(id);
    },
  };
}
