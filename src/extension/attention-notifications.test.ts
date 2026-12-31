import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../webview/test-fixtures';
import { AttentionNotifications } from './attention-notifications';
import type {
  AttentionNotificationHost,
  AttentionNotificationSettings,
  AttentionNotificationTransport,
} from './attention-notifications';
import type { PendingAttentionEntry } from './session-state-manager';

function allSoundEvents(enabled: boolean): AttentionNotificationSettings['sound'] {
  return {
    permission: enabled,
    question: enabled,
    completed: enabled,
    'plan-ready': enabled,
    'background-stuck': enabled,
  };
}

function createNotifications() {
  const pending = new Map<string, PendingAttentionEntry>();
  const completionRevisions = new Map<string, number>();
  const settings: AttentionNotificationSettings = {
    sound: allSoundEvents(true),
    native: true,
  };
  const host = {
    getPending: () => pending,
    completionRevisionFor: (sessionID: string) => completionRevisions.get(sessionID),
    getSettings: () => settings,
    isFocused: vi.fn(() => false),
    isInScope: vi.fn(() => true),
    loadWindowFilter: vi.fn<NonNullable<AttentionNotificationHost['loadWindowFilter']>>(),
    titleFor: vi.fn<AttentionNotificationHost['titleFor']>(() => 'Fix tests'),
    loadTitle: vi.fn<AttentionNotificationHost['loadTitle']>(() => undefined),
    loadParent: vi.fn<AttentionNotificationHost['loadParent']>(() => undefined),
    projectNameFor: vi.fn<AttentionNotificationHost['projectNameFor']>(() => 'Project'),
    reportError: vi.fn<AttentionNotificationHost['reportError']>(),
  };
  const transport = {
    show: vi.fn<AttentionNotificationTransport['show']>(async () => {}),
    dismiss: vi.fn<AttentionNotificationTransport['dismiss']>(async () => {}),
    playSound: vi.fn(async () => {}),
    dispose: vi.fn(),
  };
  const notifications = new AttentionNotifications(host, transport);
  const add = (id: string, kind: PendingAttentionEntry['kind'] = 'permission') => {
    pending.set(id, { kind, sessionID: 'session', label: 'Run command', props: {} });
    notifications.update();
  };
  const complete = (sessionID = 'session', kind: 'completed' | 'plan-ready' = 'completed') => {
    completionRevisions.set(sessionID, (completionRevisions.get(sessionID) ?? 0) + 1);
    notifications.complete(sessionID, kind);
  };
  return { notifications, pending, completionRevisions, settings, host, transport, add, complete };
}

describe('AttentionNotifications', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(['permission', 'question', 'completed', 'plan-ready'] as const)(
    'notifies only the unfocused originating window for %s when another window is active',
    async (kind) => {
      const background = createNotifications();
      const active = createNotifications();
      active.host.isFocused.mockReturnValue(true);
      for (const window of [background, active]) {
        if (kind === 'permission' || kind === 'question') window.add('request', kind);
        else window.complete('session', kind);
      }
      await vi.advanceTimersByTimeAsync(300);
      expect(background.transport.show).toHaveBeenCalledOnce();
      expect(background.transport.playSound).toHaveBeenCalledOnce();
      expect(active.transport.show).not.toHaveBeenCalled();
      expect(active.transport.playSound).not.toHaveBeenCalled();
    }
  );

  it('keeps the three display fields single-line and supplies missing-name fallbacks', async () => {
    const test = createNotifications();
    test.host.projectNameFor.mockReturnValue(' Project\nname ');
    test.host.titleFor.mockReturnValue(' Chat\ttitle ');
    test.complete();
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).toHaveBeenLastCalledWith({
      projectName: 'Project: Project name',
      chatTitle: 'Chat title',
      message: 'Response ready',
      sessionID: 'session',
    });
    test.host.projectNameFor.mockReturnValue(undefined);
    test.host.titleFor.mockReturnValue('  ');
    test.complete();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(test.transport.show).toHaveBeenLastCalledWith({
      projectName: 'Project: Varro',
      chatTitle: 'Untitled chat',
      message: 'Response ready',
      sessionID: 'session',
    });
  });

  it.each([
    { sound: false, native: false },
    { sound: true, native: false },
    { sound: false, native: true },
    { sound: true, native: true },
  ])('honors independent opt-ins: %o', async (settings) => {
    const test = createNotifications();
    test.settings.native = settings.native;
    test.settings.sound = allSoundEvents(settings.sound);
    test.add('request');
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).toHaveBeenCalledTimes(Number(settings.native));
    expect(test.transport.playSound).toHaveBeenCalledTimes(Number(settings.sound));
  });

  it('looks up the parent of a completion that joins while another is being checked', async () => {
    const test = createNotifications();
    const reads = new Map(['first', 'late'].map((id) => [id, deferred<void>()]));
    test.host.loadParent.mockImplementation((id) => reads.get(id)?.promise);
    test.complete('first');
    await vi.advanceTimersByTimeAsync(300);
    test.complete('late');
    reads.get('first')!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.transport.show).not.toHaveBeenCalled();

    // The server says the late session is a subagent.
    test.completionRevisions.delete('late');
    reads.get('late')!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.transport.show).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionID: 'first', message: 'Response ready' })
    );
  });

  it('batches a burst and does not repeat notifications for pending IDs', async () => {
    const test = createNotifications();
    test.add('permission');
    test.add('question', 'question');
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).toHaveBeenCalledWith({
      projectName: 'Project: Project',
      chatTitle: 'Fix tests',
      sessionID: 'session',
      message: 'Permission approval needed; Your answer is needed',
    });
    test.notifications.update();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(test.transport.playSound).toHaveBeenCalledTimes(1);
    expect(test.transport.show).toHaveBeenCalledTimes(1);
  });

  describe.each([true, false])('event choices with native notifications=%s', (native) => {
    it.each(['permission', 'question', 'completed', 'plan-ready'] as const)(
      'mutes only the selected %s sound',
      async (kind) => {
        const test = createNotifications();
        test.settings.native = native;
        test.settings.sound[kind] = false;
        if (kind === 'permission' || kind === 'question') test.add('request', kind);
        else test.complete('session', kind);
        await vi.advanceTimersByTimeAsync(300);
        expect(test.transport.playSound).not.toHaveBeenCalled();
        expect(test.transport.show).toHaveBeenCalledTimes(Number(native));
      }
    );
  });

  describe('possibly stuck background processes', () => {
    it('notifies once per stuck episode and again after it clears', async () => {
      const test = createNotifications();
      test.notifications.backgroundStuck('session', true);
      await vi.advanceTimersByTimeAsync(300);
      expect(test.transport.show).toHaveBeenCalledWith({
        projectName: 'Project: Project',
        chatTitle: 'Fix tests',
        sessionID: 'session',
        message: 'Background process may be stuck',
      });
      expect(test.transport.playSound).toHaveBeenCalledOnce();
      // Repeated status events in the same episode stay quiet.
      test.notifications.backgroundStuck('session', true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(test.transport.show).toHaveBeenCalledOnce();
      test.notifications.backgroundStuck('session', false);
      test.notifications.backgroundStuck('session', true);
      await vi.advanceTimersByTimeAsync(300);
      expect(test.transport.show).toHaveBeenCalledTimes(2);
    });

    it('drops a queued alert when the flag clears before delivery', async () => {
      const test = createNotifications();
      test.notifications.backgroundStuck('session', true);
      test.notifications.backgroundStuck('session', false);
      await vi.advanceTimersByTimeAsync(300);
      expect(test.transport.show).not.toHaveBeenCalled();
      expect(test.transport.playSound).not.toHaveBeenCalled();
    });

    it('honors its own sound choice and focus', async () => {
      const muted = createNotifications();
      muted.settings.sound['background-stuck'] = false;
      muted.notifications.backgroundStuck('session', true);
      await vi.advanceTimersByTimeAsync(300);
      expect(muted.transport.show).toHaveBeenCalledOnce();
      expect(muted.transport.playSound).not.toHaveBeenCalled();
      const focused = createNotifications();
      focused.host.isFocused.mockReturnValue(true);
      focused.notifications.backgroundStuck('session', true);
      await vi.advanceTimersByTimeAsync(300);
      expect(focused.transport.show).not.toHaveBeenCalled();
    });
  });

  it('does not let a disabled sound-only event consume the cooldown', async () => {
    const test = createNotifications();
    test.settings.native = false;
    test.settings.sound.permission = false;
    test.add('muted-permission');
    await vi.advanceTimersByTimeAsync(300);
    test.complete();
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.playSound).toHaveBeenCalledOnce();
  });

  it('plays one sound for a mixed burst when any event has its sound enabled', async () => {
    const test = createNotifications();
    test.settings.sound.completed = false;
    test.complete();
    test.add('permission');
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).toHaveBeenCalledOnce();
    expect(test.transport.playSound).toHaveBeenCalledOnce();
  });

  it.each(['permission', 'question', 'completed', 'plan-ready'] as const)(
    'rechecks the %s checkbox before playing a queued sound',
    async (kind) => {
      const test = createNotifications();
      if (kind === 'permission' || kind === 'question') test.add('request', kind);
      else test.complete('session', kind);
      test.settings.sound[kind] = false;
      await vi.advanceTimersByTimeAsync(300);
      expect(test.transport.playSound).not.toHaveBeenCalled();
      expect(test.transport.show).toHaveBeenCalledOnce();
    }
  );

  it.each([
    { sound: false, native: false },
    { sound: true, native: false },
    { sound: false, native: true },
    { sound: true, native: true },
  ])('uses the same opt-ins for completions: %o', async (settings) => {
    const test = createNotifications();
    test.settings.native = settings.native;
    test.settings.sound = allSoundEvents(settings.sound);
    test.complete();
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).toHaveBeenCalledTimes(Number(settings.native));
    expect(test.transport.playSound).toHaveBeenCalledTimes(Number(settings.sound));
    if (settings.native)
      expect(test.transport.show).toHaveBeenCalledWith({
        projectName: 'Project: Project',
        chatTitle: 'Fix tests',
        message: 'Response ready',
        sessionID: 'session',
      });
  });

  it.each(['focused', 'new-turn', 'disabled', 'out-of-scope'] as const)(
    'rechecks queued completion after %s',
    async (change) => {
      const test = createNotifications();
      test.complete();
      if (change === 'focused') test.host.isFocused.mockReturnValue(true);
      if (change === 'new-turn') test.completionRevisions.set('session', 2);
      if (change === 'disabled')
        Object.assign(test.settings, { sound: allSoundEvents(false), native: false });
      if (change === 'out-of-scope') test.host.isInScope.mockReturnValue(false);
      await vi.advanceTimersByTimeAsync(300);
      expect(test.transport.show).not.toHaveBeenCalled();
      expect(test.transport.playSound).not.toHaveBeenCalled();
    }
  );

  it('coalesces permissions and completions into one sound and banner', async () => {
    const test = createNotifications();
    test.add('permission');
    test.complete('another-session');
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).toHaveBeenCalledWith({
      projectName: 'Project: Project',
      chatTitle: 'Fix tests',
      sessionID: 'session',
      message: 'Permission approval needed; Updates in 1 other chat',
    });
    expect(test.transport.playSound).toHaveBeenCalledOnce();
  });

  it('filters out alerts owned by another window before choosing the click target and sound', async () => {
    const test = createNotifications();
    test.settings.sound.completed = false;
    test.host.loadWindowFilter.mockResolvedValue((id) => id === 'local');
    test.add('permission');
    test.complete('local');
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionID: 'local', message: 'Response ready' })
    );
    expect(test.transport.playSound).not.toHaveBeenCalled();
    expect(test.pending.has('permission')).toBe(true);
  });

  it('cancels a sound-only batch when focus returns during a window lookup', async () => {
    const test = createNotifications();
    test.settings.native = false;
    const lookup = deferred<(id: string) => boolean>();
    test.host.loadWindowFilter.mockReturnValue(lookup.promise);
    test.complete();
    await vi.advanceTimersByTimeAsync(300);
    expect(test.host.loadWindowFilter).toHaveBeenCalledOnce();
    test.host.isFocused.mockReturnValue(true);
    test.notifications.update();
    test.host.isFocused.mockReturnValue(false);
    lookup.resolve(() => true);
    await vi.advanceTimersByTimeAsync(0);
    expect(test.transport.playSound).not.toHaveBeenCalled();
  });

  it('applies the cooldown to completions and keeps the latest turn for each session', async () => {
    const test = createNotifications();
    test.complete();
    await vi.advanceTimersByTimeAsync(300);
    test.complete();
    test.complete();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(test.transport.show).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.transport.show).toHaveBeenCalledTimes(2);
    expect(test.transport.playSound).toHaveBeenCalledTimes(2);
  });

  it('delivers new requests after the cooldown without postponing them on each update', async () => {
    const test = createNotifications();
    test.add('first');
    await vi.advanceTimersByTimeAsync(300);
    test.add('second');
    await vi.advanceTimersByTimeAsync(4_800);
    test.add('third');
    await vi.advanceTimersByTimeAsync(199);
    expect(test.transport.show).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(test.transport.show).toHaveBeenCalledTimes(2);
    expect(test.transport.playSound).toHaveBeenCalledTimes(2);
  });

  it.each(['focused', 'resolved', 'out-of-scope', 'disabled'] as const)(
    'rechecks %s before delivery even without another update',
    async (change) => {
      const test = createNotifications();
      test.add('request');
      if (change === 'focused') test.host.isFocused.mockReturnValue(true);
      if (change === 'resolved') test.pending.clear();
      if (change === 'out-of-scope') test.host.isInScope.mockReturnValue(false);
      if (change === 'disabled')
        Object.assign(test.settings, { sound: allSoundEvents(false), native: false });
      await vi.advanceTimersByTimeAsync(300);
      expect(test.transport.show).not.toHaveBeenCalled();
      expect(test.transport.playSound).not.toHaveBeenCalled();
    }
  );

  it('does not alert retroactively when leaving a conversation already seen', async () => {
    const test = createNotifications();
    test.host.isFocused.mockReturnValue(true);
    test.add('seen');
    test.host.isFocused.mockReturnValue(false);
    test.notifications.update();
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).not.toHaveBeenCalled();
    test.add('new', 'question');
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).toHaveBeenCalledWith({
      projectName: 'Project: Project',
      chatTitle: 'Fix tests',
      message: 'Your answer is needed',
      sessionID: 'session',
    });
  });

  it('cancels a queued alert after a brief return to the conversation', async () => {
    const test = createNotifications();
    test.add('request');
    test.host.isFocused.mockReturnValue(true);
    test.notifications.update();
    test.host.isFocused.mockReturnValue(false);
    test.notifications.update();
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.show).not.toHaveBeenCalled();
    expect(test.transport.playSound).not.toHaveBeenCalled();
  });

  it('dismisses only the returning window once without clearing pending attention', async () => {
    const returning = createNotifications();
    const background = createNotifications();
    for (const window of [returning, background]) window.add('request');
    await vi.advanceTimersByTimeAsync(300);
    returning.host.isFocused.mockReturnValue(true);
    returning.settings.native = false;
    returning.notifications.update();
    returning.notifications.update();
    background.notifications.update();
    expect(returning.transport.dismiss).toHaveBeenCalledOnce();
    expect(background.transport.dismiss).not.toHaveBeenCalled();
    expect(returning.pending.has('request')).toBe(true);
    returning.host.isFocused.mockReturnValue(false);
    returning.notifications.update();
    returning.host.isFocused.mockReturnValue(true);
    returning.notifications.update();
    expect(returning.transport.dismiss).toHaveBeenCalledTimes(2);
    expect(returning.transport.show).toHaveBeenCalledOnce();
  });

  it('reports dismissal failures separately from showing notifications and playing sound', async () => {
    const test = createNotifications();
    const error = new Error('Dismissal unavailable');
    test.transport.dismiss.mockRejectedValue(error);
    test.host.isFocused.mockReturnValue(true);
    test.notifications.update();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.host.reportError).toHaveBeenCalledExactlyOnceWith('dismiss', error);
    expect(test.transport.show).not.toHaveBeenCalled();
    expect(test.transport.playSound).not.toHaveBeenCalled();
  });

  it('keeps sound independent of native delivery failure and reports the failure', async () => {
    const test = createNotifications();
    const error = new Error('notification service unavailable');
    test.transport.show.mockRejectedValue(error);
    test.add('request');
    await vi.advanceTimersByTimeAsync(300);
    expect(test.transport.playSound).toHaveBeenCalledOnce();
    expect(test.host.reportError).toHaveBeenCalledWith('native', error);
  });

  it('cancels scheduled delivery and disposes the transport', async () => {
    const test = createNotifications();
    test.add('request');
    test.complete();
    test.notifications.dispose();
    test.add('late');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(test.transport.show).not.toHaveBeenCalled();
    expect(test.transport.playSound).not.toHaveBeenCalled();
    expect(test.transport.dismiss).not.toHaveBeenCalled();
    expect(test.transport.dispose).toHaveBeenCalledOnce();
  });
});
