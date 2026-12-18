/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- These tests build raw OpenCode payload fixtures and deliver untyped webview messages. */
import { runInNewContext } from 'node:vm';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseSchedules, type ScheduleInfo, type SchedulesSnapshot } from './schedules-service';
import {
  buildSchedulesViewState,
  describeCron,
  describeTrigger,
  renderSchedulesHtml,
  type SchedulesViewState,
} from './schedules-view';

function schedule(overrides: Record<string, unknown> = {}): ScheduleInfo {
  const [parsed] =
    parseSchedules([
      {
        id: 'aut_1',
        name: 'Morning summary',
        directory: '/repo/packages/app',
        sessionID: 'ses_creator',
        trigger: { type: 'cron', cron: '0 9 * * 1-5' },
        tz: 'UTC',
        action: { type: 'prompt', prompt: 'Summarize issues', to: { session: 'ses_target' } },
        status: 'active',
        nextDueAt: Date.now() + 3_600_000,
        runCount: 3,
        lastRunAt: Date.now() - 60_000,
        lastOutcome: 'fired',
        lastOutput: 'All quiet',
        time: { created: 1, updated: 2 },
        ...overrides,
      },
    ]) ?? [];
  if (!parsed) throw new Error('Invalid schedule fixture');
  return parsed;
}

function snapshot(schedules: ScheduleInfo[], patch: Partial<SchedulesSnapshot> = {}) {
  return {
    availability: 'available',
    unsupported: false,
    schedules,
    runNow: true,
    loading: false,
    ...patch,
  } satisfies SchedulesSnapshot;
}

describe('describeCron', () => {
  it.each([
    ['0 9 * * *', 'Every day at 9:00 AM'],
    ['30 9 * * 1-5', 'Weekdays at 9:30 AM'],
    ['0 10 * * 0,6', 'Weekends at 10:00 AM'],
    ['0 18 * * 1,3', 'Every Monday and Wednesday at 6:00 PM'],
    ['0 9 * * 7', 'Every Sunday at 9:00 AM'],
    ['5 * * * *', 'Every hour at :05'],
    ['0 */6 * * *', 'Every 6 hours at :00'],
    ['*/15 * * * *', 'Every 15 minutes'],
    ['* * * * *', 'Every minute'],
  ])('describes %s', (cron, label) => {
    expect(describeCron(cron, 'en-US')).toBe(label);
  });

  it.each(['0 9 1 * *', '0 9-17 * * *', '0,15,30 * * * *', '@daily', '61 * * * *', '0 9 * * MON'])(
    'keeps %s as cron text',
    (cron) => {
      expect(describeCron(cron, 'en-US')).toBeUndefined();
    }
  );
});

describe('describeTrigger', () => {
  it('describes intervals, events, and one-off times', () => {
    expect(describeTrigger(schedule({ trigger: { type: 'every', every: '1 hour' } }))).toBe(
      'Every hour'
    );
    expect(describeTrigger(schedule({ trigger: { type: 'every', every: '30 minutes' } }))).toBe(
      'Every 30 minutes'
    );
    expect(
      describeTrigger(schedule({ trigger: { type: 'event', server: 'github', event: 'push' } }))
    ).toBe('push from github');
    // A wall-clock time without an offset is shown as written.
    expect(
      describeTrigger(
        schedule({ trigger: { type: 'at', at: '2026-12-09T09:00' }, nextDueAt: undefined }),
        'en-US'
      )
    ).toBe('Once, Dec 9, 2026, 9:00 AM');
  });

  it('falls back to the cron text and tolerates unknown time zones', () => {
    expect(describeTrigger(schedule({ trigger: { type: 'cron', cron: '0 9 1 * *' } }))).toBe(
      '0 9 1 * *'
    );
    expect(() =>
      describeTrigger(
        schedule({ trigger: { type: 'at', at: '2026-12-09T09:00:00Z' }, tz: 'Mars/Base' })
      )
    ).not.toThrow();
  });
});

describe('buildSchedulesViewState', () => {
  it('orders running and active schedules first and offers only valid controls', () => {
    const state = buildSchedulesViewState(
      snapshot([
        schedule({ id: 'done', status: 'done', lastOutcome: 'expired' }),
        schedule({ id: 'paused', status: 'paused', lastOutcome: 'failed' }),
        schedule({ id: 'later', nextDueAt: Date.now() + 7_200_000 }),
        schedule({ id: 'soon', nextDueAt: Date.now() + 60_000 }),
        schedule({
          id: 'event',
          trigger: { type: 'event', server: 'github', event: 'push' },
          nextDueAt: undefined,
        }),
        schedule({ id: 'running', running: true }),
      ]),
      [{ name: 'repo', path: '/repo' }],
      'en-US'
    );

    expect(state.rows.map((row) => row.id)).toEqual([
      'running',
      'soon',
      'later',
      'event',
      'paused',
      'done',
    ]);
    const byId = new Map(state.rows.map((row) => [row.id, row]));
    expect(byId.get('soon')).toMatchObject({
      location: 'repo/packages/app',
      trigger: 'Weekdays at 9:00 AM',
      triggerDetail: '0 9 * * 1-5',
      canPause: true,
      canResume: false,
      canRunNow: true,
      targetSessionID: 'ses_target',
      creatorSessionID: 'ses_creator',
    });
    expect(byId.get('soon')?.canDelete).toBe(false);
    expect(byId.get('running')).toMatchObject({
      statusLabel: 'Running',
      canRunNow: false,
      canDelete: false,
    });
    expect(byId.get('event')?.canRunNow).toBe(false);
    expect(byId.get('paused')).toMatchObject({
      statusLabel: 'Paused after a failure',
      canPause: false,
      canResume: true,
      canRunNow: false,
      canDelete: true,
      nextDueAt: undefined,
    });
    expect(byId.get('done')).toMatchObject({
      statusLabel: 'Expired',
      canPause: false,
      canResume: false,
      canDelete: true,
    });
  });

  it('marks rows inside the current project folder', () => {
    const state = buildSchedulesViewState(
      snapshot([
        schedule({ id: 'here' }),
        schedule({ id: 'root', directory: '/repo' }),
        schedule({ id: 'other', directory: '/other' }),
      ]),
      [{ name: 'repo', path: '/repo' }],
      'en-US',
      '/repo/packages/app'
    );
    expect(state.project).toEqual({ name: 'repo/packages/app', path: '/repo/packages/app' });
    expect(state.rows.map((row) => [row.id, row.inProject])).toEqual([
      ['here', true],
      ['root', false],
      ['other', false],
    ]);
    expect(buildSchedulesViewState(snapshot([schedule()]), []).project).toBeUndefined();
  });

  it('hides Run now when the server lacks the route', () => {
    const state = buildSchedulesViewState(snapshot([schedule()], { runNow: false }), []);
    expect(state.rows[0]).toMatchObject({ canRunNow: false, location: '/repo/packages/app' });
  });
});

function openPage(page = document.implementation.createHTMLDocument()) {
  page.documentElement.innerHTML = renderSchedulesHtml('vscode-webview-resource:');
  const events = new window.EventTarget();
  const postMessage = vi.fn();
  const setState = vi.fn();
  // The page reads time only through this clock, so spinner timing is deterministic.
  let clock = Date.now();
  const timers = new Map<number, { callback: () => void; at: number }>();
  let nextTimer = 1;
  // Execute only the script generated by the Schedules renderer with isolated page APIs.
  runInNewContext(page.querySelector('script')!.textContent!, {
    document: page,
    window: events,
    acquireVsCodeApi: () => ({ postMessage, getState: () => undefined, setState }),
    setInterval: vi.fn(),
    setTimeout: (callback: () => void, delay: number) => {
      timers.set(nextTimer, { callback, at: clock + delay });
      return nextTimer++;
    },
    clearTimeout: (id: number) => timers.delete(id),
    Intl,
    Date: Object.assign(
      function FakeDate(...args: ConstructorParameters<typeof Date>) {
        return new Date(...args);
      },
      { now: () => clock }
    ),
    Math,
    Map,
    Set,
    Array,
    String,
  });
  const receive = (data: unknown) => {
    const event = new window.Event('message');
    Object.defineProperty(event, 'data', { value: data });
    events.dispatchEvent(event);
  };
  const advance = (ms: number) => {
    clock += ms;
    for (const [id, timer] of timers) {
      if (timer.at > clock) continue;
      timers.delete(id);
      timer.callback();
    }
  };
  return {
    page,
    postMessage,
    receive,
    advance,
    show: (state: SchedulesViewState) => receive({ type: 'state', state }),
  };
}

describe('Schedules page', () => {
  it('asks for state when it loads', () => {
    const view = openPage();
    expect(view.page.querySelector('h1')?.textContent).toBe('Schedules');
    expect(view.postMessage).toHaveBeenCalledExactlyOnceWith({ action: 'ready' });
    expect(view.page.querySelector('#content')?.textContent).toContain('Loading schedules');
  });

  it('keeps a failed run distinct from an active schedule and clears it on recovery', () => {
    const view = openPage();
    const update = (lastOutcome: string) =>
      view.show(buildSchedulesViewState(snapshot([schedule({ lastOutcome })]), []));
    update('failed');
    expect(view.page.querySelector('.title .badge')?.textContent).toBe('Active');
    expect(view.page.querySelector('.title')?.textContent).toContain('Last run failed');
    expect(view.page.querySelector('.meta')?.textContent).not.toContain('Failed');
    update('fired');
    expect(view.page.querySelector('.title')?.textContent).not.toContain('Last run failed');
    expect(view.page.querySelector('.meta')?.textContent).toContain('Ran');
  });

  it('shows schedules as text and sends pause and run requests', () => {
    const view = openPage();
    const name = '<img src=x onerror=alert(1)>';
    view.show(
      buildSchedulesViewState(snapshot([schedule({ name })]), [{ name: 'repo', path: '/repo' }])
    );

    const item = view.page.querySelector('.schedule')!;
    expect(item.querySelector('.title span')?.textContent).toBe(name);
    expect(item.querySelector('img')).toBeNull();
    expect(item.textContent).toContain('Weekdays at 9:00 AM');
    expect(item.textContent).toContain('repo/packages/app');
    expect(view.page.querySelector('#summary')?.textContent).toBe('1 active · 0 paused');

    const buttons = [...item.querySelectorAll<HTMLButtonElement>('.actions button')];
    // Active schedules must be paused before they can be deleted.
    expect(buttons.map((button) => button.title)).toEqual(['Pause', 'Run now']);
    expect(buttons.map((button) => button.className)).toEqual(['icon pause', 'icon run']);
    expect(buttons[1]!.getAttribute('aria-label')).toBe(`Run now: ${name}`);
    expect(
      buttons.every((button) => button.textContent === '' && button.querySelector('svg'))
    ).toBe(true);
    buttons[1]!.click();
    expect(view.postMessage).toHaveBeenLastCalledWith({
      action: 'control',
      id: 'aut_1',
      control: 'run',
    });
    // Controls stay disabled until the extension answers.
    expect(
      [...view.page.querySelectorAll<HTMLButtonElement>('.actions button')].every(
        (button) => button.disabled
      )
    ).toBe(true);

    view.receive({ type: 'control-result', id: 'aut_1', error: 'Run now needs OpenCode 2.4.5' });
    expect(view.page.querySelector('.row-error')?.textContent).toBe('Run now needs OpenCode 2.4.5');
    expect(view.page.querySelector<HTMLButtonElement>('.actions button')?.disabled).toBe(false);
  });

  it('shows an instant Run now as running for a minimum time', () => {
    const view = openPage();
    view.show(buildSchedulesViewState(snapshot([schedule()]), []));
    const badge = () => view.page.querySelector('.title .badge')!;
    const run = () => view.page.querySelector<HTMLButtonElement>('.actions button.run')!;

    run().click();
    expect(badge().textContent).toBe('Running');
    expect(badge().className).toBe('badge running');
    expect(run().classList.contains('pulsing')).toBe(true);

    // The job finished at once; polling and the answer arrive before the minimum elapses.
    view.advance(50);
    view.show(buildSchedulesViewState(snapshot([schedule()]), []));
    view.receive({ type: 'control-result', id: 'aut_1' });
    expect(badge().textContent).toBe('Running');
    expect(run().disabled).toBe(true);

    view.advance(1150);
    expect(badge().textContent).toBe('Active');
    expect(run().disabled).toBe(false);
    expect(run().classList.contains('pulsing')).toBe(false);

    // A failed request shows its error at once.
    run().click();
    view.receive({ type: 'control-result', id: 'aut_1', error: 'Server unavailable' });
    expect(badge().textContent).toBe('Active');
    expect(view.page.querySelector('.row-error')?.textContent).toBe('Server unavailable');
  });

  it('keeps focus on the same schedule control through polling and row changes', () => {
    // A detached HTMLDocument has no focusable browsing context.
    const frame = document.createElement('iframe');
    document.body.append(frame);
    onTestFinished(() => frame.remove());
    const view = openPage(frame.contentDocument!);
    const first = schedule({ id: 'first' });
    const show = (rows: ScheduleInfo[]) => view.show(buildSchedulesViewState(snapshot(rows), []));
    const button = (selector: string) =>
      view.page.querySelector<HTMLButtonElement>(`[data-id="aut_1"] ${selector}`)!;
    show([first, schedule()]);
    button('.pause').focus();
    show([first, schedule()]);
    expect(view.page.activeElement).toBe(button('.pause'));
    show([schedule({ status: 'paused' })]);
    expect(view.page.activeElement).toBe(button('.expand'));
    button('.expand').click();
    button('[data-focus="creator"]').focus();
    show([schedule()]);
    expect(view.page.activeElement).toBe(button('[data-focus="creator"]'));
    const refresh = view.page.querySelector<HTMLButtonElement>('#refresh')!;
    refresh.focus();
    show([schedule()]);
    expect(view.page.activeElement).toBe(refresh);
  });

  it('expands details with the action, last output, and session links', () => {
    const view = openPage();
    view.show(buildSchedulesViewState(snapshot([schedule()]), []));

    view.page.querySelector<HTMLButtonElement>('.expand')!.click();

    const details = view.page.querySelector('.details')!;
    expect(view.page.querySelector('.expand')?.getAttribute('aria-expanded')).toBe('true');
    expect(details.textContent).toContain('Summarize issues');
    expect(details.querySelector('.last-output')?.textContent).toBe('All quiet');
    const links = [
      ...details.querySelectorAll<HTMLButtonElement>('button.link:not([data-focus^="copy-"])'),
    ];
    expect(links).toHaveLength(2);
    links[0]!.click();
    expect(view.postMessage).toHaveBeenLastCalledWith({
      action: 'openSession',
      sessionId: 'ses_target',
      directory: '/repo/packages/app',
    });
  });

  /** An expanded schedule in a focusable frame, with Cmd+A dispatch and host-forwarding spy. */
  function openSelectablePage() {
    // A detached HTMLDocument has no focusable browsing context.
    const frame = document.createElement('iframe');
    document.body.append(frame);
    onTestFinished(() => frame.remove());
    const view = openPage(frame.contentDocument!);
    const show = () => view.show(buildSchedulesViewState(snapshot([schedule()]), []));
    show();
    view.page.querySelector<HTMLButtonElement>('.expand')!.click();
    // VS Code forwards keydowns that reach the window to its own keybindings.
    const forwarded = vi.fn();
    frame.contentWindow!.addEventListener('keydown', forwarded);
    return {
      view,
      show,
      forwarded,
      block: (field: string) =>
        view.page.querySelector<HTMLPreElement>(`pre[data-block="${field}"]`)!,
      selected: () => view.page.getSelection()!.toString(),
      selectAll: (target: Element, init: KeyboardEventInit = { metaKey: true }) => {
        const event = new KeyboardEvent('keydown', {
          key: 'a',
          code: 'KeyA',
          bubbles: true,
          cancelable: true,
          ...init,
        });
        target.dispatchEvent(event);
        return event;
      },
    };
  }

  it('selects only the focused text block on Cmd+A and keeps the selection through updates', () => {
    const { view, show, forwarded, block, selected, selectAll } = openSelectablePage();

    block('action').focus();
    const event = selectAll(block('action'));
    expect(event.defaultPrevented).toBe(true);
    expect(forwarded).not.toHaveBeenCalled();
    expect(selected()).toBe('Summarize issues');

    show();
    expect(view.page.activeElement).toBe(block('action'));
    expect(selected()).toBe('Summarize issues');

    // A partial, backward selection keeps its range and direction.
    const text = block('output').firstChild!;
    view.page.getSelection()!.setBaseAndExtent(text, 7, text, 2);
    show();
    expect(selected()).toBe('l qui');
    expect(view.page.getSelection()!.anchorOffset).toBe(7);

    // Outside a block, Cmd+A keeps the default page selection.
    const button = view.page.querySelector<HTMLButtonElement>('.expand')!;
    button.focus();
    view.page.getSelection()!.removeAllRanges();
    expect(selectAll(button, { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(forwarded).toHaveBeenCalledOnce();
  });

  it('keeps a page-wide selection when Cmd+A repeats with a block refocused', () => {
    const { view, show, forwarded, block, selected, selectAll } = openSelectablePage();
    // VS Code's Select All refocuses the last focused element, here the output block, then
    // selects the whole page.
    block('output').focus();
    view.page.getSelection()!.selectAllChildren(view.page.body);
    const page = selected();
    expect(page).toContain('Schedules');
    expect(page).toContain('Summarize issues');

    const repeat = selectAll(block('output'));
    expect(repeat.defaultPrevented).toBe(false);
    expect(forwarded).toHaveBeenCalledOnce();
    expect(selected()).toBe(page);

    // A selection partly inside the block also reaches past it.
    const heading = view.page.querySelector('h1')!.firstChild!;
    const output = block('output').firstChild!;
    view.page.getSelection()!.setBaseAndExtent(heading, 0, output, 3);
    expect(selectAll(block('output')).defaultPrevented).toBe(false);
    expect(forwarded).toHaveBeenCalledTimes(2);

    // A selection that does not touch the block still gives way to box-local Select All.
    view.page.getSelection()!.setBaseAndExtent(heading, 0, heading, 5);
    expect(selectAll(block('output')).defaultPrevented).toBe(true);
    expect(selected()).toBe('All quiet');
    // So does a selection inside the block.
    view.page.getSelection()!.setBaseAndExtent(output, 1, output, 4);
    expect(selectAll(block('output')).defaultPrevented).toBe(true);
    expect(selected()).toBe('All quiet');
    expect(forwarded).toHaveBeenCalledTimes(2);

    // The box-local selection still survives an unchanged refresh.
    show();
    expect(view.page.activeElement).toBe(block('output'));
    expect(selected()).toBe('All quiet');
  });

  it('copies the action and output through the extension', () => {
    const view = openPage();
    view.show(buildSchedulesViewState(snapshot([schedule()]), []));
    view.page.querySelector<HTMLButtonElement>('.expand')!.click();
    const copy = (field: string) =>
      view.page.querySelector<HTMLButtonElement>(`[data-focus="copy-${field}"]`)!;

    expect(copy('action').getAttribute('aria-label')).toBe('Copy Prompt');
    copy('output').click();
    expect(view.postMessage).toHaveBeenLastCalledWith({ action: 'copy', text: 'All quiet' });
    expect(copy('output').textContent).toBe('Copied');
    expect(copy('action').textContent).toBe('Copy');
    view.advance(1500);
    expect(copy('output').textContent).toBe('Copy');
  });

  it('hides completed schedules until asked and offers Resume for paused ones', () => {
    const view = openPage();
    view.show(
      buildSchedulesViewState(
        snapshot([
          schedule({ id: 'paused', status: 'paused' }),
          schedule({ id: 'done', status: 'done' }),
        ]),
        []
      )
    );

    expect(view.page.querySelectorAll('.schedule')).toHaveLength(1);
    expect(
      [...view.page.querySelectorAll<HTMLButtonElement>('.actions button')].map(
        (button) => button.title
      )
    ).toEqual(['Resume', 'Delete']);

    const toggle = view.page.querySelector<HTMLInputElement>('#show-done')!;
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change'));
    expect(view.page.querySelectorAll('.schedule')).toHaveLength(2);
  });

  it('shows why schedules are unavailable instead of a list', () => {
    const view = openPage();
    view.show({
      availability: 'unavailable',
      reason: 'Schedules need an OpenCode V2 server.',
      loading: false,
      rows: [],
    });

    const notice = view.page.querySelector<HTMLElement>('#notice')!;
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe('Schedules need an OpenCode V2 server.');
    expect(view.page.querySelector('.schedule')).toBeNull();
  });

  it('keeps rows visible beside a refresh error', () => {
    const view = openPage();
    view.show({
      ...buildSchedulesViewState(snapshot([schedule()]), []),
      error: '500 Internal error',
    });

    expect(view.page.querySelector('#notice')?.className).toBe('notice error');
    expect(view.page.querySelectorAll('.schedule')).toHaveLength(1);
  });

  it('asks the extension to delete, including completed schedules', () => {
    const view = openPage();
    view.show(buildSchedulesViewState(snapshot([schedule({ status: 'done' })]), []));
    const toggle = view.page.querySelector<HTMLInputElement>('#show-done')!;
    toggle.checked = true;
    toggle.dispatchEvent(new window.Event('change'));

    const remove = view.page.querySelector<HTMLButtonElement>('button.danger')!;
    expect(remove.getAttribute('aria-label')).toBe('Delete: Morning summary');
    remove.click();

    expect(view.postMessage).toHaveBeenLastCalledWith({ action: 'delete', id: 'aut_1' });
    expect(view.page.querySelector<HTMLButtonElement>('button.danger')?.disabled).toBe(true);
    // A cancelled confirmation answers without an error and re-enables the row.
    view.receive({ type: 'control-result', id: 'aut_1' });
    expect(view.page.querySelector<HTMLButtonElement>('button.danger')?.disabled).toBe(false);
    expect(view.page.querySelector('.row-error')).toBeNull();
  });

  it('filters to the current project until turned off, and turns it back on when asked', () => {
    const view = openPage();
    const toggle = view.page.querySelector<HTMLLabelElement>('#project-toggle')!;
    const input = view.page.querySelector<HTMLInputElement>('#current-project')!;
    view.show(buildSchedulesViewState(snapshot([schedule()]), []));
    expect(toggle.hidden).toBe(true);

    view.show(
      buildSchedulesViewState(
        snapshot([
          schedule({ id: 'here', name: 'Here', directory: '/repo' }),
          schedule({ id: 'away', name: 'Away', directory: '/other', status: 'paused' }),
        ]),
        [{ name: 'repo', path: '/repo' }],
        'en-US',
        '/repo'
      )
    );
    const names = () =>
      [...view.page.querySelectorAll('.title span:first-child')].map((node) => node.textContent);
    expect(toggle.hidden).toBe(false);
    expect(toggle.title).toBe('/repo');
    expect(input.checked).toBe(true);
    expect(names()).toEqual(['Here']);
    expect(view.page.querySelector('#summary')?.textContent).toBe('1 active · 0 paused');

    input.checked = false;
    input.dispatchEvent(new window.Event('change'));
    expect(names()).toEqual(['Here', 'Away']);
    expect(view.page.querySelector('#summary')?.textContent).toBe('1 active · 1 paused');

    view.receive({ type: 'focus-project' });
    expect(input.checked).toBe(true);
    expect(names()).toEqual(['Here']);
  });

  it('explains an empty current project when other folders have schedules', () => {
    const view = openPage();
    view.show(
      buildSchedulesViewState(
        snapshot([schedule({ directory: '/other' })]),
        [{ name: 'repo', path: '/repo' }],
        'en-US',
        '/repo'
      )
    );
    expect(view.page.querySelector('.empty')?.textContent).toBe(
      'No schedules in repo. Turn off Current project to see other folders.'
    );
  });

  it('spins Refresh until the refreshed list arrives, for at least a moment', () => {
    const view = openPage();
    const loaded = buildSchedulesViewState(snapshot([schedule()]), []);
    view.show(loaded);
    const refresh = view.page.querySelector<HTMLButtonElement>('#refresh')!;

    refresh.click();
    expect(refresh.classList.contains('spinning')).toBe(true);
    expect(refresh.getAttribute('aria-busy')).toBe('true');
    refresh.click();
    expect(
      view.postMessage.mock.calls.filter(([message]) => message.action === 'refresh')
    ).toHaveLength(1);

    view.show({ ...loaded, loading: true });
    view.advance(100);
    view.show(loaded);
    // A quick answer keeps spinning until the minimum has passed.
    view.advance(400);
    expect(refresh.classList.contains('spinning')).toBe(true);
    view.advance(100);
    expect(refresh.classList.contains('spinning')).toBe(false);
    expect(refresh.hasAttribute('aria-busy')).toBe(false);
  });

  it('stops spinning if no answer arrives', () => {
    const view = openPage();
    const refresh = view.page.querySelector<HTMLButtonElement>('#refresh')!;
    refresh.click();
    view.advance(14_999);
    expect(refresh.classList.contains('spinning')).toBe(true);
    view.advance(1);
    expect(refresh.classList.contains('spinning')).toBe(false);
  });

  it('keeps the displayed order through live updates until refreshed or revisited', () => {
    const view = openPage();
    const ids = () =>
      [...view.page.querySelectorAll<HTMLElement>('.schedule')].map((item) => item.dataset.id);
    const show = (statuses: Record<string, 'active' | 'paused'>, reorder = false) =>
      view.receive({
        type: 'state',
        state: buildSchedulesViewState(
          snapshot(
            Object.entries(statuses).map(([id, status], index) =>
              schedule({ id, status, nextDueAt: Date.now() + (index + 1) * 60_000 })
            )
          ),
          []
        ),
        reorder,
      });

    show({ a: 'active', b: 'active', c: 'paused' });
    expect(ids()).toEqual(['a', 'b', 'c']);

    // Pausing a sorts it after b on the server, but the row stays where the user clicked it.
    show({ a: 'paused', b: 'active', c: 'paused' });
    expect(ids()).toEqual(['a', 'b', 'c']);
    // A new schedule takes its sorted place; a removed one disappears.
    show({ a: 'paused', b: 'active', d: 'active', c: 'paused' });
    expect(ids()).toEqual(['a', 'd', 'b', 'c']);

    view.page.querySelector<HTMLButtonElement>('#refresh')!.click();
    show({ a: 'paused', b: 'active', d: 'active' });
    expect(ids()).toEqual(['b', 'd', 'a']);

    show({ a: 'active', b: 'active', d: 'active' });
    expect(ids()).toEqual(['b', 'd', 'a']);
    show({ a: 'active', b: 'active', d: 'active' }, true);
    expect(ids()).toEqual(['a', 'b', 'd']);
  });

  it('sends Refresh to the extension from an icon button', () => {
    const view = openPage();
    const refresh = view.page.querySelector<HTMLButtonElement>('#refresh')!;
    expect(refresh.getAttribute('aria-label')).toBe('Refresh');
    expect(refresh.textContent?.trim()).toBe('');
    expect(refresh.querySelector('svg')).not.toBeNull();
    refresh.click();
    expect(view.postMessage).toHaveBeenLastCalledWith({ action: 'refresh' });
  });
});
