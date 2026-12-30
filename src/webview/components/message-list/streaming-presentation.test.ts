import { flush as flushSolid, createEffect, createRoot } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TextPart } from '../../types';
import { StreamingPresentation } from './streaming-presentation';
import type { PresentationItem } from './streaming-presentation';

function text(value: string, id = 'text'): PresentationItem {
  return { key: `message\u0000${id}`, partId: id, kind: 'text', text: value };
}
function activity(
  id: string,
  running = false,
  durationMs?: number
): Extract<PresentationItem, { kind: 'activity' }> {
  return {
    key: `message\u0000${id}`,
    partId: id,
    kind: 'activity',
    running,
    active: true,
    expanded: false,
    // Default to reasoning's animated lifecycle; tool-specific cases disable it.
    animateExit: true,
    durationMs,
  };
}
function part(id = 'text'): TextPart {
  return { id, sessionID: 'session', messageID: 'message', type: 'text', text: '' };
}

function tool(id: string, running = true, startedAt = Date.now()) {
  return { ...activity(id, running), animateExit: false, startedAt };
}

describe('StreamingPresentation', () => {
  let queue: StreamingPresentation;
  const exits = new Map<string, () => void>();
  const beforeGroup = vi.fn();
  const beforeLastExit = vi.fn();
  const update = (
    items: PresentationItem[],
    options: {
      scope?: string;
      immediate?: boolean;
      live?: boolean;
      keepRunningVisible?: boolean;
    } = {}
  ) => {
    queue.update({
      scope: options.scope ?? 'session',
      turn: 'turn',
      items,
      live: options.live ?? true,
      immediate: options.immediate ?? false,
      keepRunningVisible: options.keepRunningVisible,
    });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    flushSolid();
    exits.clear();
    beforeGroup.mockClear();
    beforeLastExit.mockClear();
    queue = new StreamingPresentation({
      beforeExit: vi.fn(),
      beforeGroup,
      beforeLastExit,
      afterExit: (key, complete) => {
        exits.set(key, complete);
      },
    });
    flushSolid();
  });
  afterEach(() => {
    queue.dispose();
    flushSolid();
    vi.useRealTimers();
    flushSolid();
  });

  it('does not revisit grouped tools on paced text timer ticks', async () => {
    let reads = 0;
    const completed = Array.from({ length: 1000 }, (_, index) => ({
      ...tool(`completed-${index}`, false),
      get kind(): 'activity' {
        reads += 1;
        return 'activity';
      },
    }));
    update(completed);
    flushSolid();
    update([...completed, text('A streamed response with enough text to pace across ticks.')]);
    flushSolid();
    reads = 0;
    flushSolid();
    await vi.advanceTimersByTimeAsync(300);
    flushSolid();
    expect(reads).toBe(0);
    expect(queue.textForPart(part())).toBe(
      'A streamed response with enough text to pace across ticks.'
    );
    expect(queue.pending()).toBe(false);
  });

  it('keeps only one running tool visible and admits queued tools after an exit', async () => {
    update([]);
    flushSolid();
    update([activity('one', true), activity('two', true), activity('three', true)]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual(['message\u0000one']);
    expect([...queue.hiddenParts()]).toEqual(['message\u0000two', 'message\u0000three']);
    expect(vi.getTimerCount()).toBe(0);

    update([activity('one'), activity('two', true), activity('three', true)]);
    flushSolid();
    expect([...queue.exitingActivity()]).toEqual(['message\u0000one']);
    expect(queue.hiddenParts().has('message\u0000three')).toBe(true);
    exits.get('message\u0000one')!();
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual(['message\u0000two']);
  });

  it('groups tool previews without an exit animation and immediately frees the slot', async () => {
    update([]);
    flushSolid();
    const tools = [
      { ...activity('one', false, 1_000), animateExit: false },
      { ...activity('two', true), animateExit: false },
    ];
    update(tools);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_299);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000one']);
    expect([...queue.hiddenParts()]).toEqual(['message\u0000two']);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(queue.retainedActivity().size).toBe(0);
    expect(queue.exitingActivity().size).toBe(0);
    expect([...queue.visibleActivity()]).toEqual(['message\u0000two']);
    expect(beforeGroup).toHaveBeenLastCalledWith(new Set(['message\u0000one']));
    expect(exits.size).toBe(0);
    expect(beforeLastExit).not.toHaveBeenCalled();
  });

  it('finishes the final tool preview without an animation or cleanup timer', async () => {
    update([]);
    flushSolid();
    update([{ ...activity('one'), animateExit: false }]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_300);
    flushSolid();
    expect(queue.retainedActivity().size).toBe(0);
    expect(queue.exitingActivity().size).toBe(0);
    expect(queue.pending()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(beforeGroup).toHaveBeenLastCalledWith(new Set(['message\u0000one']));
    expect(exits.size).toBe(0);
  });

  it('groups a settled finished tool without a preview while a running one still previews', async () => {
    update([]);
    flushSolid();
    update([
      { ...tool('settled', false), settled: true },
      { ...tool('running'), settled: true },
    ]);
    flushSolid();

    expect(queue.hiddenParts().has('message\u0000settled')).toBe(false);
    expect(queue.hiddenParts().has('message\u0000running')).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect(queue.visibleActivity().has('message\u0000settled')).toBe(false);
    expect(queue.retainedActivity().has('message\u0000settled')).toBe(false);
    expect([...queue.visibleActivity()]).toEqual(['message\u0000running']);
  });

  it('accumulates activities with a shared key in one slot and groups them together', async () => {
    const edit = (id: string, running = false, durationMs?: number) => ({
      ...tool(id, running),
      durationMs,
      accumulateKey: 'edits:message',
    });
    update([]);
    flushSolid();
    update([edit('one', true), edit('two', false, 50), edit('three', true)]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_000);
    flushSolid();
    // A short finished member joins the block instead of being skipped for a longer tool.
    expect([...queue.visibleActivity()]).toEqual(['message\u0000one', 'message\u0000three']);
    expect([...queue.retainedActivity()]).toEqual(['message\u0000two']);
    expect(queue.hiddenParts().size).toBe(0);

    update([edit('one', false, 900), edit('two', false, 50), edit('three', true)]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    // A running member holds the finished ones in place.
    expect([...queue.retainedActivity()]).toEqual(['message\u0000one', 'message\u0000two']);
    expect([...queue.visibleActivity()]).toEqual(['message\u0000three']);

    beforeGroup.mockClear();
    update([edit('one', false, 900), edit('two', false, 50), edit('three', false, 3_000)]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_300);
    flushSolid();
    expect(queue.retainedActivity().size).toBe(0);
    expect(queue.visibleActivity().size).toBe(0);
    // The block leaves in one collapse, not member by member.
    expect(beforeGroup).toHaveBeenCalledOnce();
    expect(beforeGroup).toHaveBeenLastCalledWith(
      new Set(['message\u0000one', 'message\u0000two', 'message\u0000three'])
    );
  });

  it('keeps one slot for activities with different accumulate keys', async () => {
    update([]);
    flushSolid();
    update([
      { ...tool('one'), accumulateKey: 'edits:first' },
      { ...tool('two'), accumulateKey: 'edits:second' },
      tool('three'),
    ]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_000);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual(['message\u0000one']);
    expect([...queue.hiddenParts()]).toEqual(['message\u0000two', 'message\u0000three']);
  });

  it('keeps an inspected tool open and groups it immediately when closed', async () => {
    update([]);
    flushSolid();
    const preview = { ...activity('one'), animateExit: false };
    update([preview]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    queue.inspectActivity(preview.key, true);
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual([preview.key]);
    queue.inspectActivity(preview.key, false);
    flushSolid();
    expect(queue.retainedActivity().size).toBe(0);
    expect(queue.exitingActivity().size).toBe(0);
    expect(beforeGroup).toHaveBeenLastCalledWith(new Set([preview.key]));
    expect(exits.size).toBe(0);
  });

  it('rotates long-running tools through queued previews in alternating one-second slots', async () => {
    update([]);
    flushSolid();
    const tools = [tool('long'), tool('two'), tool('three')];
    update(tools);
    flushSolid();
    await vi.advanceTimersByTimeAsync(2_999);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[0]!.key]);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[1]!.key]);
    expect([...queue.hiddenParts()]).toEqual([tools[0]!.key, tools[2]!.key]);
    for (const expected of [tools[0]!, tools[2]!, tools[0]!, tools[1]!]) {
      await vi.advanceTimersByTimeAsync(999);
      flushSolid();
      expect(queue.visibleActivity().has(expected.key)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect([...queue.visibleActivity()]).toEqual([expected.key]);
      expect(queue.exitingActivity().size).toBe(0);
    }
    expect(beforeGroup).not.toHaveBeenCalled();
    expect(exits.size).toBe(0);
  });

  it('counts running tools on the visible tool of each segment through rotation', async () => {
    update([]);
    flushSolid();
    const [above, long, two, three] = [tool('above'), tool('long'), tool('two'), tool('three')];
    const boundary = text('Checking the runs.');
    const thinking = activity('thinking', true);
    update([above, thinking, boundary, long, two, three]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(2_900);
    flushSolid();
    for (let step = 0; step < 50; step += 1) {
      const shown = [...queue.visibleActivity()].filter((key) => key !== above.key);
      expect(shown).toHaveLength(1);
      // The segment above runs one tool, and reasoning isn't a tool.
      expect([...queue.runningToolCounts()]).toEqual([[shown[0], 3]]);
      await vi.advanceTimersByTimeAsync(100);
      flushSolid();
    }

    const finish = (item: typeof long) => ({ ...item, running: false, durationMs: 9_000 });
    update([above, thinking, boundary, long, two, finish(three)]);
    flushSolid();
    expect([...queue.runningToolCounts().values()]).toEqual([2]);
    update([above, thinking, boundary, long, finish(two), finish(three)]);
    flushSolid();
    expect(queue.runningToolCounts().size).toBe(0);
  });

  it('gives a queued completed tool one second before grouping it and returning to the long tool', async () => {
    update([]);
    flushSolid();
    const long = tool('long');
    const completed = { ...tool('completed', false), durationMs: 800 };
    const short = { ...tool('short', false), durationMs: 499 };
    update([long, short, completed]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual([completed.key]);
    expect([...queue.hiddenParts()]).toEqual([long.key]);
    await vi.advanceTimersByTimeAsync(999);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual([completed.key]);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([long.key]);
    expect(queue.retainedActivity().size).toBe(0);
    expect(queue.exitingActivity().size).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([long.key]);
    expect(queue.pending()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['text', 'instant'] as const)(
    'keeps running tools on both sides of %s visible instead of rotating between them',
    async (kind) => {
      update([]);
      flushSolid();
      const above = tool('above');
      const boundary: PresentationItem =
        kind === 'text' ? text('Checking both runs.') : { key: 'edit', partId: 'edit', kind };
      update([above]);
      flushSolid();
      await vi.advanceTimersByTimeAsync(5_000);
      flushSolid();
      update([above, boundary]);
      flushSolid();
      await vi.advanceTimersByTimeAsync(1_000);
      flushSolid();
      const below = tool('below');
      update([above, boundary, below]);
      flushSolid();
      await vi.advanceTimersByTimeAsync(100);
      flushSolid();
      for (let step = 0; step < 100; step += 1) {
        expect([...queue.visibleActivity()]).toEqual([above.key, below.key]);
        expect(queue.hiddenParts().size).toBe(0);
        await vi.advanceTimersByTimeAsync(100);
        flushSolid();
      }
      expect(vi.getTimerCount()).toBe(0);

      update([{ ...above, running: false, durationMs: 16_000 }, boundary, below]);
      flushSolid();
      expect([...queue.visibleActivity()]).toEqual([below.key]);
      expect(beforeGroup).toHaveBeenLastCalledWith(new Set([above.key]));
    }
  );

  it('rotates queued tools separately on each side of text', async () => {
    update([]);
    flushSolid();
    const above = [tool('above-long'), tool('above-next')];
    const below = [tool('below-long'), tool('below-next')];
    update([...above, text('Checking both runs.'), ...below]);
    flushSolid();
    const seen = new Set<string>();
    for (let step = 0; step < 100; step += 1) {
      await vi.advanceTimersByTimeAsync(100);
      flushSolid();
      const visible = queue.visibleActivity();
      if (step >= 30) {
        expect(above.filter((item) => visible.has(item.key))).toHaveLength(1);
        expect(below.filter((item) => visible.has(item.key))).toHaveLength(1);
      }
      for (const key of visible) seen.add(key);
    }
    expect(seen).toEqual(new Set([...above, ...below].map((item) => item.key)));
  });

  it('does not rotate an inspected tool and resumes rotation when it closes', async () => {
    update([]);
    flushSolid();
    const tools = [tool('long'), tool('two')];
    update(tools);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    queue.inspectActivity(tools[0]!.key, true);
    flushSolid();
    await vi.advanceTimersByTimeAsync(5_000);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[0]!.key]);
    expect(vi.getTimerCount()).toBe(0);
    queue.inspectActivity(tools[0]!.key, false);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[1]!.key]);
    queue.inspectActivity(tools[1]!.key, true);
    flushSolid();
    await vi.advanceTimersByTimeAsync(5_000);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[1]!.key]);
    queue.inspectActivity(tools[1]!.key, false);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[0]!.key]);
  });

  it('groups a hidden long tool when it completes without interrupting the current one-second preview', async () => {
    update([]);
    flushSolid();
    const long = tool('long');
    const two = tool('two');
    const three = tool('three');
    update([long, two, three]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_500);
    flushSolid();
    update([{ ...long, running: false, durationMs: 3_500 }, two, three]);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([two.key]);
    expect(queue.hiddenParts().has(long.key)).toBe(false);
    await vi.advanceTimersByTimeAsync(499);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([two.key]);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([three.key]);
  });

  it('starts rotation for an already-long tool when a queued tool arrives and cancels it on reset', async () => {
    update([]);
    flushSolid();
    const long = tool('long');
    update([long]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(5_000);
    flushSolid();
    expect(vi.getTimerCount()).toBe(0);
    update([long, tool('two')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(99);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([long.key]);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual(['message\u0000two']);
    queue.reset();
    flushSolid();
    expect(vi.getTimerCount()).toBe(0);
    expect(queue.visibleActivity().size).toBe(0);
    expect(queue.hiddenParts().size).toBe(0);
  });

  it('uses known execution time to rotate a hydrated long tool without waiting three more seconds', async () => {
    const now = Date.now();
    const tools = [tool('long', true, now - 10_000), tool('two', true, now)];
    update(tools);
    flushSolid();
    await vi.advanceTimersByTimeAsync(599);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[0]!.key]);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[1]!.key]);
  });

  it('counts each rotation slot from the painted frame and ignores stale paint callbacks', async () => {
    const paints: Array<() => void> = [];
    queue.dispose();
    flushSolid();
    queue = new StreamingPresentation({
      beforeExit: vi.fn(),
      beforeGroup,
      beforeLastExit,
      afterExit: vi.fn(),
      afterShow: (painted) => paints.push(painted),
    });
    flushSolid();
    update([]);
    flushSolid();
    const tools = [tool('long'), tool('two')];
    update(tools);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    paints.shift()!();
    flushSolid();
    await vi.advanceTimersByTimeAsync(2_900);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[1]!.key]);
    await vi.advanceTimersByTimeAsync(200);
    flushSolid();
    const painted = paints.shift()!;
    painted();
    flushSolid();
    await vi.advanceTimersByTimeAsync(999);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[1]!.key]);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([tools[0]!.key]);
    queue.flush();
    flushSolid();
    painted();
    flushSolid();
    paints.shift()!();
    flushSolid();
    expect(queue.visibleActivity().size).toBe(0);
    expect(queue.hiddenParts().size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['text', 'instant'] as const)(
    'groups completed previews and queued tools immediately when %s arrives',
    async (kind) => {
      update([]);
      flushSolid();
      const tools = [activity('one'), activity('two'), activity('three')];
      update(tools);
      flushSolid();
      await vi.advanceTimersByTimeAsync(220);
      flushSolid();
      expect(queue.retainedActivity().size).toBe(1);
      expect(queue.hiddenParts().has('message\u0000three')).toBe(true);

      update([
        ...tools,
        kind === 'text' ? text('Ready') : { key: 'edit', partId: 'edit', kind: 'instant' },
      ]);
      flushSolid();
      expect(queue.retainedActivity().size).toBe(0);
      expect(queue.exitingActivity().size).toBe(0);
      expect(queue.hiddenParts().size).toBe(0);
      expect(beforeGroup).toHaveBeenLastCalledWith(new Set(tools.map((item) => item.key)));
      await vi.advanceTimersByTimeAsync(32);
      flushSolid();
      if (kind === 'text') expect(queue.textForPart(part())).toBe('Ready');
      expect(queue.pending()).toBe(false);
    }
  );

  it.each([
    { running: true, durationMs: undefined },
    { running: false, durationMs: 500 },
    { running: false, durationMs: 1_000 },
  ])('skips queued short tools in favor of $running/$durationMs activity', async (alternative) => {
    update([]);
    flushSolid();
    const tools = [
      activity('short', false, 499),
      activity('preferred', alternative.running, alternative.durationMs),
      activity('instant', false, 0),
    ];
    update(tools);
    flushSolid();
    expect([...queue.hiddenParts()]).toEqual(['message\u0000preferred']);
    expect(beforeGroup).toHaveBeenLastCalledWith(
      new Set(['message\u0000short', 'message\u0000instant'])
    );
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    expect([...queue.visibleActivity(), ...queue.retainedActivity()]).toEqual([
      'message\u0000preferred',
    ]);
    update(
      tools.map((item) => (item.partId === 'preferred' ? activity('preferred', false, 700) : item))
    );
    flushSolid();
    await vi.runAllTimersAsync();
    flushSolid();
    expect(queue.hiddenParts().size).toBe(0);
    expect(queue.pending()).toBe(false);
    expect(beforeGroup).toHaveBeenCalledTimes(1);
  });

  it('preserves short previews when no longer or running activity is available', async () => {
    update([]);
    flushSolid();
    update([activity('one', false, 20), activity('two', false, 499)]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000one']);
    expect([...queue.hiddenParts()]).toEqual(['message\u0000two']);
    expect(beforeGroup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_200);
    flushSolid();
    exits.get('message\u0000one')!();
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000two']);
  });

  it('does not guess unknown durations or use grouped history to skip short previews', async () => {
    update([activity('history', false, 1_000)]);
    flushSolid();
    update([activity('history', false, 1_000), activity('short', false, 100), activity('unknown')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000short']);
    expect([...queue.hiddenParts()]).toEqual(['message\u0000unknown']);
    update([
      activity('history', false, 1_000),
      activity('short', false, 100),
      activity('running', true),
    ]);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000short']);
  });

  it('skips a queued tool once its short duration becomes known', async () => {
    update([]);
    flushSolid();
    update([activity('one', true), activity('two', true), activity('three', true)]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    update([activity('one', true), activity('two', false, 100), activity('three', true)]);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual(['message\u0000one']);
    expect([...queue.hiddenParts()]).toEqual(['message\u0000three']);
    expect(beforeGroup).toHaveBeenLastCalledWith(new Set(['message\u0000two']));
    update([activity('one'), activity('two', false, 100), activity('three', true), text('Ready')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(120);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual(['message\u0000three']);
  });

  it('releases text past running tools and groups them as soon as they complete', async () => {
    update([]);
    flushSolid();
    const tools = [activity('one', true), activity('two', true), activity('three', true)];
    update(tools);
    flushSolid();
    await vi.advanceTimersByTimeAsync(220);
    flushSolid();
    update([...tools, text('Ready')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(32);
    flushSolid();
    expect(queue.textForPart(part())).toBe('Ready');
    expect(queue.visibleActivity().size).toBe(1);
    update([activity('one'), activity('two'), activity('three'), text('Ready')]);
    flushSolid();
    expect(queue.visibleActivity().size).toBe(0);
    expect(queue.hiddenParts().size).toBe(0);
    expect(queue.pending()).toBe(false);
  });

  it('keeps promoted tools queued when the tray slot is occupied', async () => {
    update([]);
    flushSolid();
    const tools = [activity('one', true), activity('two', true), activity('three', true)];
    update(tools);
    flushSolid();
    await vi.advanceTimersByTimeAsync(220);
    flushSolid();
    queue.showActivity('message\u0000three');
    flushSolid();
    expect(queue.visibleActivity().size).toBe(1);
    expect(queue.hiddenParts().has('message\u0000three')).toBe(true);
    update([activity('one'), activity('two', true), tools[2]!, text('Continuing')]);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual(['message\u0000two']);
    expect(queue.hiddenParts().has('message\u0000three')).toBe(true);
  });

  it('shows a hydrated running tool at once and keeps its preview after it finishes', async () => {
    update([tool('one')]);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual(['message\u0000one']);
    expect(queue.hiddenParts().size).toBe(0);
    update([tool('one', false)]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_999);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000one']);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(queue.retainedActivity().size).toBe(0);
  });

  it('limits hydrated running tools to one slot', async () => {
    update([activity('one', true), activity('two', true), activity('three', true)]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect(queue.visibleActivity().size).toBe(1);
    expect([...queue.hiddenParts()]).toEqual(['message\u0000two', 'message\u0000three']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores empty text boundaries and preserves a new activity group after text', async () => {
    update([]);
    flushSolid();
    update([activity('one'), text('')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    expect(queue.retainedActivity().has('message\u0000one')).toBe(true);
    update([activity('one'), text('Ready'), activity('two')]);
    flushSolid();
    expect(queue.retainedActivity().size).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000two']);
    expect(queue.textForPart(part())).toBe('Ready');
  });

  it('groups an open thought before the answer paints and keeps later activity separate', async () => {
    const thought = { ...activity('thought', true), groupOnContent: true };
    const next = { ...activity('next', true), groupOnContent: true };
    update([thought, text('  ')]);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([thought.key]);
    update([thought, text('Ready'), next]);
    flushSolid();
    expect(queue.isGroupedActivity(thought.key)).toBe(true);
    expect(queue.textForPart(part())).toBe('Ready');
    expect(beforeGroup).toHaveBeenCalledWith(new Set([thought.key]));
    await vi.advanceTimersByTimeAsync(150);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([next.key]);
    update([{ ...thought, running: false }, text('Ready'), next]);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([next.key]);
    expect(queue.retainedActivity().size).toBe(0);
    expect(queue.exitingActivity().size).toBe(0);
    expect(beforeGroup).toHaveBeenCalledTimes(1);
  });

  it('leaves an inspected thought open across following content until closed', async () => {
    const thought = { ...activity('thought', true), groupOnContent: true };
    update([thought]);
    queue.inspectActivity(thought.key, true);
    update([thought, text('Ready')]);
    await vi.advanceTimersByTimeAsync(32);
    flushSolid();
    expect([...queue.visibleActivity()]).toEqual([thought.key]);
    expect(queue.textForPart(part())).toBe('Ready');
    queue.inspectActivity(thought.key, false);
    flushSolid();
    expect(queue.isGroupedActivity(thought.key)).toBe(true);
  });

  it('shows loaded history immediately and paces only subsequent additions', async () => {
    update([activity('old'), text('Already here')]);
    flushSolid();
    expect(queue.textForPart(part())).toBe('Already here');
    expect(queue.pending()).toBe(false);
    expect(queue.retainedActivity().size).toBe(0);
    update([activity('old'), text('Already here. ' + 'A fresh readable paragraph. '.repeat(80))]);
    flushSolid();
    expect(queue.textForPart(part())).toBe('Already here');
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    const displayed = queue.textForPart(part())!;
    expect(displayed.length).toBeGreaterThan('Already here'.length);
    expect(displayed.length).toBeLessThan(1_500);
    await vi.advanceTimersByTimeAsync(200);
    flushSolid();
    expect(queue.textForPart(part())).toBe(
      'Already here. ' + 'A fresh readable paragraph. '.repeat(80)
    );
    expect(queue.pending()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('admits an older page without flushing queued or newly arriving live text', () => {
    update([text('Started')]);
    const live = text('Started ' + 'more output '.repeat(100));
    update([live]);
    flushSolid();
    const before = queue.textForPart(part());
    queue.update({
      scope: 'session',
      turn: 'turn',
      live: true,
      immediate: false,
      historyItemCount: 2,
      items: [activity('read'), text('Historical reply', 'old'), live, text('Next', 'next')],
    });
    flushSolid();
    expect(queue.textForPart(part('old'))).toBe('Historical reply');
    expect(queue.hiddenParts().has('message\u0000read')).toBe(false);
    expect(queue.textForPart(part())).toBe(before);
    expect(queue.textForPart(part('next'))).toBe('');
    expect(queue.pending()).toBe(true);
  });

  it('admits a large completed burst one at a time and drains the remaining previews', async () => {
    update([]);
    flushSolid();
    const tools = Array.from({ length: 32 }, (_, index) => activity(`tool-${index}`));
    update(tools);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000tool-0']);
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    expect(queue.retainedActivity().size).toBe(1);
    await vi.advanceTimersByTimeAsync(20);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000tool-0']);
    await vi.advanceTimersByTimeAsync(1_080);
    flushSolid();
    expect(queue.exitingActivity().size).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000tool-1']);
    expect(queue.hiddenParts().size).toBe(30);
    await vi.runAllTimersAsync();
    flushSolid();
    expect(queue.hiddenParts().size).toBe(0);
    expect(queue.pending()).toBe(false);
  });

  it('collects parallel fast tools and waits for the actual exit without following content', async () => {
    update([]);
    flushSolid();
    update([activity('one'), activity('two')]);
    flushSolid();
    expect(queue.hiddenParts().size).toBe(2);
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000one']);
    await vi.advanceTimersByTimeAsync(120);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000one']);
    await vi.advanceTimersByTimeAsync(1_080);
    flushSolid();
    expect(queue.exitingActivity().size).toBe(1);
    await vi.advanceTimersByTimeAsync(420);
    flushSolid();
    expect(queue.exitingActivity().size).toBe(1);
    exits.get('message\u0000one')!();
    flushSolid();
    expect(beforeLastExit).toHaveBeenCalledTimes(1);
    expect([...queue.retainedActivity()]).toEqual(['message\u0000two']);
    await vi.advanceTimersByTimeAsync(600);
    flushSolid();
    exits.get('message\u0000two')!();
    flushSolid();
    expect(beforeLastExit).toHaveBeenCalledTimes(2);
    update([activity('one'), activity('two'), text('Answer follows the preview.')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(300);
    flushSolid();
    expect(queue.textForPart(part())).toBe('Answer follows the preview.');
    expect(queue.pending()).toBe(false);
  });

  it('does not restart a burst deadline when another completed tool joins it', async () => {
    update([]);
    flushSolid();
    update([activity('one')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_000);
    flushSolid();
    update([activity('one'), activity('two')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(300);
    flushSolid();
    expect([...queue.exitingActivity()]).toEqual(['message\u0000one']);
    expect(queue.hiddenParts().has('message\u0000two')).toBe(true);
    await vi.advanceTimersByTimeAsync(700);
    flushSolid();
    expect([...queue.retainedActivity()]).toEqual(['message\u0000two']);
    await vi.advanceTimersByTimeAsync(700);
    flushSolid();
    expect([...queue.exitingActivity()]).toEqual(['message\u0000two']);
    await vi.advanceTimersByTimeAsync(700);
    flushSolid();
    expect(queue.exitingActivity().size).toBe(0);
  });

  it('drains overlapping sibling text in document order across pauses between waves', async () => {
    const sibling = (id: string, value: string) => ({
      ...text(value, id),
      streamingMessageId: 'message',
    });
    update([]);
    update([sibling('a', ''), sibling('b', '')]);
    for (let wave = 1; wave <= 8; wave++) {
      update([sibling('a', 'First. '.repeat(wave)), sibling('b', 'Second. '.repeat(wave))]);
      await vi.advanceTimersByTimeAsync(350);
      flushSolid();
      expect(queue.textForPart(part('a'))).toBe('First. '.repeat(wave));
      expect(queue.textForPart(part('b'))).toBe('');
    }
    await vi.advanceTimersByTimeAsync(450);
    flushSolid();
    expect(queue.textForPart(part('b'))).toBe('Second. '.repeat(8));
    expect(queue.pending()).toBe(false);
  });

  it('waits for a recently active sibling but releases immediately when it ends', async () => {
    const first = { ...text('First.', 'a'), streamingMessageId: 'message' };
    const second = { ...text('Second.', 'b'), streamingMessageId: 'message' };
    update([]);
    update([first]);
    await vi.advanceTimersByTimeAsync(180);
    update([first, second]);
    await vi.advanceTimersByTimeAsync(80);
    flushSolid();
    expect(queue.textForPart(part('b'))).toBe('');

    update([text('First.', 'a'), second]);
    await vi.advanceTimersByTimeAsync(32);
    flushSolid();
    expect(queue.textForPart(part('b'))).toBe('Second.');
    expect(queue.pending()).toBe(false);
  });

  it('keeps standalone content behind preceding text until it has caught up', async () => {
    update([]);
    flushSolid();
    update([
      text('Prose before an edit. '.repeat(80)),
      { key: 'message\u0000edit', partId: 'edit', kind: 'instant' },
    ]);
    flushSolid();
    expect(queue.hiddenParts().has('message\u0000edit')).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    flushSolid();
    expect(queue.hiddenParts().has('message\u0000edit')).toBe(false);
    expect(queue.pending()).toBe(false);
  });

  it('bypasses prompt delays while preserving unrelated running activity', () => {
    update([]);
    flushSolid();
    update([activity('one', true), text('Waiting for approval.')]);
    flushSolid();
    update([activity('one', true), text('Waiting for approval.')], {
      immediate: true,
      keepRunningVisible: true,
    });
    flushSolid();
    expect(queue.visibleActivity().has('message\u0000one')).toBe(true);
    expect(queue.textForPart(part())).toBe('Waiting for approval.');
    expect(queue.pending()).toBe(false);
  });

  describe('while the view is hidden', () => {
    const hidden = { immediate: true, keepRunningVisible: true };

    it('keeps running tools through hide and restore, then resumes rotation', async () => {
      update([]);
      flushSolid();
      const [above, below, next] = [tool('above'), tool('below'), tool('next')];
      const items = [above, text('Checking both runs.'), below, next];
      update(items);
      flushSolid();
      await vi.advanceTimersByTimeAsync(2_500);
      flushSolid();
      const visible = [...queue.visibleActivity()];
      expect(visible).toEqual([above.key, below.key]);

      beforeGroup.mockClear();
      update(items, hidden);
      flushSolid();
      await vi.advanceTimersByTimeAsync(10_000);
      flushSolid();
      expect([...queue.visibleActivity()]).toEqual(visible);
      update(items);
      flushSolid();
      expect(queue.visibleActivity().has(above.key)).toBe(true);
      expect(beforeGroup).not.toHaveBeenCalledWith(new Set(visible));

      const seen = new Set<string>();
      for (let step = 0; step < 40; step += 1) {
        await vi.advanceTimersByTimeAsync(100);
        flushSolid();
        expect(queue.visibleActivity().size).toBe(2);
        for (const key of queue.visibleActivity()) seen.add(key);
      }
      expect(seen).toEqual(new Set([above.key, below.key, next.key]));
    });

    it('groups a tool that completes and shows the next running tool', () => {
      update([]);
      flushSolid();
      const [one, two] = [tool('one'), tool('two')];
      update([one, two], hidden);
      flushSolid();
      expect([...queue.visibleActivity()]).toEqual([one.key]);
      update([{ ...one, running: false, durationMs: 4_000 }, two], hidden);
      flushSolid();
      expect([...queue.visibleActivity()]).toEqual([two.key]);
      expect(queue.retainedActivity().size).toBe(0);
      expect(queue.hiddenParts().size).toBe(0);
    });

    it('still groups running tools on Stop and never brings them back', async () => {
      update([]);
      flushSolid();
      const items = [tool('above'), text('Checking both runs.'), tool('below')];
      update(items);
      flushSolid();
      await vi.advanceTimersByTimeAsync(500);
      flushSolid();
      update(items, hidden);
      flushSolid();
      expect(queue.visibleActivity().size).toBe(2);
      queue.flush();
      flushSolid();
      expect(queue.visibleActivity().size).toBe(0);
      // The server can still report the tools as running until it acknowledges the abort.
      for (const options of [hidden, {}]) {
        update(items, options);
        flushSolid();
        await vi.advanceTimersByTimeAsync(5_000);
        flushSolid();
        expect(queue.visibleActivity().size).toBe(0);
      }
      expect(queue.pending()).toBe(false);
    });
  });

  describe('with reduced motion', () => {
    const reduced = { immediate: true, keepRunningVisible: true };

    it('shows one running tool per segment until it finishes, without rotating', async () => {
      update([], reduced);
      flushSolid();
      const [above, below, next] = [tool('above'), tool('below'), tool('next')];
      const boundary = text('Checking both runs.');
      update([above, boundary, below, next], reduced);
      flushSolid();
      for (let step = 0; step < 100; step += 1) {
        expect([...queue.visibleActivity()]).toEqual([above.key, below.key]);
        expect([...queue.hiddenParts()]).toEqual([next.key]);
        expect([...queue.runningToolCounts()]).toEqual([[below.key, 2]]);
        await vi.advanceTimersByTimeAsync(100);
        flushSolid();
      }
      update([above, boundary, { ...below, running: false, durationMs: 10_000 }, next], reduced);
      flushSolid();
      expect([...queue.visibleActivity()]).toEqual([above.key, next.key]);
      expect(queue.retainedActivity().size).toBe(0);
      expect(queue.exitingActivity().size).toBe(0);
      expect(queue.hiddenParts().size).toBe(0);
    });

    it('stops rotation on the current tool when enabled and still shows the rotated-out one', async () => {
      update([]);
      flushSolid();
      const [long, next] = [tool('long'), tool('next')];
      update([long, next]);
      flushSolid();
      await vi.advanceTimersByTimeAsync(3_200);
      flushSolid();
      expect([...queue.visibleActivity()]).toEqual([next.key]);
      update([long, next], reduced);
      flushSolid();
      await vi.advanceTimersByTimeAsync(5_000);
      flushSolid();
      expect([...queue.visibleActivity()]).toEqual([next.key]);
      update([long, { ...next, running: false, durationMs: 8_000 }], reduced);
      flushSolid();
      expect([...queue.visibleActivity()]).toEqual([long.key]);
    });

    it('keeps an opened tool after it completes until it is closed or stopped', () => {
      update([], reduced);
      flushSolid();
      const [one, two] = [tool('one'), tool('two')];
      const completed = { ...one, running: false, durationMs: 4_000 };
      update([one, two], reduced);
      flushSolid();
      queue.inspectActivity(one.key, true);
      flushSolid();
      update([completed, two], reduced);
      flushSolid();
      expect([...queue.retainedActivity()]).toEqual([one.key]);
      queue.inspectActivity(one.key, false);
      flushSolid();
      expect(queue.retainedActivity().size).toBe(0);
      expect([...queue.visibleActivity()]).toEqual([two.key]);

      queue.inspectActivity(two.key, true);
      flushSolid();
      queue.flush();
      flushSolid();
      expect(queue.visibleActivity().size + queue.retainedActivity().size).toBe(0);
    });
  });

  it('keeps the single slot occupied after its painted-frame callback', async () => {
    const paints: Array<() => void> = [];
    queue.dispose();
    flushSolid();
    queue = new StreamingPresentation({
      beforeExit: vi.fn(),
      beforeGroup: vi.fn(),
      beforeLastExit,
      afterExit: vi.fn(),
      afterShow: (painted) => {
        paints.push(painted);
      },
    });
    flushSolid();
    update([]);
    flushSolid();
    update([activity('one', true), activity('two', true), activity('three', true)]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    expect(queue.visibleActivity().size).toBe(1);
    await vi.advanceTimersByTimeAsync(120);
    flushSolid();
    expect(queue.visibleActivity().size).toBe(1);
    paints[0]!();
    flushSolid();
    await vi.advanceTimersByTimeAsync(119);
    flushSolid();
    expect(queue.visibleActivity().size).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    flushSolid();
    expect(queue.visibleActivity().size).toBe(1);
    expect(paints).toHaveLength(1);
    queue.flush();
    flushSolid();
    paints[0]!();
    flushSolid();
    expect(queue.pending()).toBe(false);
    expect(queue.visibleActivity().size).toBe(0);
  });

  it('keeps an inspected completed tool open and releases the answer gate', async () => {
    update([]);
    flushSolid();
    update([activity('one')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(100);
    flushSolid();
    queue.inspectActivity('message\u0000one', true);
    flushSolid();
    update([activity('one'), text('Ready to read')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(3_000);
    flushSolid();
    expect(queue.retainedActivity().has('message\u0000one')).toBe(true);
    expect(queue.textForPart(part())).toBe('Ready to read');
    expect(queue.pending()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    queue.inspectActivity('message\u0000one', false);
    flushSolid();
    expect(queue.retainedActivity().size).toBe(0);
    await vi.advanceTimersByTimeAsync(700);
    flushSolid();
    expect(queue.exitingActivity().size).toBe(0);
  });

  it('applies shorter and divergent canonical corrections and discards queued suffixes', async () => {
    update([text('Prefix')]);
    flushSolid();
    update([text('Prefix ' + 'queued words '.repeat(100))]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(64);
    flushSolid();
    update([text('Corrected')]);
    flushSolid();
    expect(queue.textForPart(part())).toBe('Corrected');
    update([text('Short')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(500);
    flushSolid();
    expect(queue.textForPart(part())).toBe('Short');
    expect(queue.pending()).toBe(false);
  });

  it('does not split surrogate pairs and eventually reveals the exact Unicode text', async () => {
    update([]);
    flushSolid();
    const target = '🙂'.repeat(1_000);
    update([text(target)]);
    flushSolid();
    for (let index = 0; index < 10; index += 1) {
      await vi.advanceTimersByTimeAsync(32);
      flushSolid();
      const displayed = queue.textForPart(part())!;
      expect(displayed).toMatch(/^(?:🙂)*$/u);
      expect(target.startsWith(displayed)).toBe(true);
    }
    expect(queue.textForPart(part())).toBe(target);
  });

  it('flushes immediately for interruption and rejects callbacks from a replaced session', async () => {
    update([]);
    flushSolid();
    update([activity('one')]);
    flushSolid();
    await vi.advanceTimersByTimeAsync(1_300);
    flushSolid();
    const staleExit = exits.get('message\u0000one')!;
    update([activity('one'), text('Queued answer')]);
    flushSolid();
    queue.flush();
    flushSolid();
    expect(queue.textForPart(part())).toBe('Queued answer');
    expect(queue.pending()).toBe(false);
    update([text('Another session')], { scope: 'other' });
    flushSolid();
    staleExit();
    flushSolid();
    await vi.advanceTimersByTimeAsync(5_000);
    flushSolid();
    expect(queue.textForPart(part())).toBe('Another session');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels scheduled text and activity work on disposal', () => {
    update([]);
    flushSolid();
    update([activity('one'), text('Pending')]);
    flushSolid();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    queue.dispose();
    flushSolid();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases reactive readers of the previous turn even when the next turn is empty', async () => {
    update([]);
    flushSolid();
    update([text('Queued words. '.repeat(100))]);
    flushSolid();
    let observed: string | undefined;
    const dispose = createRoot((disposeRoot) => {
      createEffect(
        () => queue.textForPart(part()),
        (value) => {
          observed = value;
        }
      );
      return disposeRoot;
    });
    await vi.advanceTimersByTimeAsync(32);
    flushSolid();
    expect(observed?.length).toBeGreaterThan(0);
    queue.update({ scope: 'session', turn: 'next', items: [], live: true, immediate: false });
    flushSolid();
    expect(observed).toBeUndefined();
    expect(queue.canSmoothFollow()).toBe(false);
    dispose();
    flushSolid();
  });
});
