import { afterEach, expect, it, vi } from 'vitest';
import type { DraftContent } from './unconfirmed-send';

type SavedState = ReturnType<NonNullable<Window['__vscodeWebviewState']>['getState']>;

// SAFETY: Tests own the optional host bootstrap state and clear it after each case.
const hostWindow = window as typeof window & { __initialWebviewState?: object };
const content: DraftContent = { saved: 'digest', hasText: true };

/** Another launch has its own memory, but reads the same storage. */
async function launch() {
  vi.resetModules();
  return import('./sending-drafts');
}

afterEach(() => {
  delete hostWindow.__initialWebviewState;
  localStorage.clear();
});

it('does not take over a send from another browser tab', async () => {
  const first = await launch();
  first.keepSendingDraft({ key: 'draft', text: 'Continue', content });

  const second = await launch();
  expect(second.claimInterruptedSends('draft')).toEqual([]);
});

it('claims a send once, until it is unclaimed', async () => {
  const surface = { surface: 'sidebar', viewId: 'sidebar', initialRoute: { type: 'new-session' } };
  hostWindow.__initialWebviewState = { webviewContext: surface };
  let saved: SavedState = {};
  vi.stubGlobal('__vscodeWebviewState', {
    getState: () => saved,
    setState: (next: SavedState) => {
      saved = next;
    },
  });
  const first = await launch();
  first.keepSendingDraft({ key: 'draft', text: 'Continue', content });
  expect(first.claimInterruptedSends('draft')).toEqual([]);

  const second = await launch();
  const [draft] = second.claimInterruptedSends('draft');
  expect(draft).toMatchObject({ text: 'Continue', content });
  expect(second.claimInterruptedSends('draft')).toEqual([]);
  second.unclaimInterruptedSends([draft!.id]);
  expect(second.claimInterruptedSends('draft')).toHaveLength(1);

  second.releaseSendingDrafts([draft!.id]);
  expect((await launch()).claimInterruptedSends('draft')).toEqual([]);
  vi.unstubAllGlobals();
});
