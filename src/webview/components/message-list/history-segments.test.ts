import { describe, expect, it } from 'vitest';
import {
  getAssistantActivityGroupMap,
  preserveAssistantActivityGroupKeys,
} from '../../lib/assistant-activity';
import type { AssistantMessage, MessageEntry, Part, UserMessage } from '../../types';
import { projectAutomaticActionMessage } from '../message/UserMessageContent';
import {
  deriveHistoryActivity,
  deriveHistoryBoundaries,
  type HistoryActivity,
  getFrozenSegmentBoundary,
  getHistorySegmentEnd,
  mergeSegmentMaps,
  restrictPartKeys,
  restrictStreamingProjection,
  sameStreamingProjection,
} from './history-segments';
import { getMessageBlockBoundaryMap, getRenderEmptyMessageIds } from './row-layout';

function user(id: string, parts: Part[]): MessageEntry {
  const info: UserMessage = {
    id,
    sessionID: 'session-1',
    role: 'user',
    time: { created: 1 },
    agent: 'build',
    model: { providerID: 'openai', modelID: 'gpt-4o' },
  };
  return { info, parts };
}

function assistant(id: string): MessageEntry {
  const info: AssistantMessage = {
    id,
    sessionID: 'session-1',
    role: 'assistant',
    time: { created: 1, completed: 2 },
    parentID: 'user-1',
    modelID: 'gpt-4o',
    providerID: 'openai',
    mode: 'default',
    path: { cwd: '/workspace', root: '/workspace' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  return { info, parts: [] };
}

function text(id: string, messageID: string, value: string, synthetic = false): Part {
  return { id, messageID, sessionID: 'session-1', type: 'text', text: value, synthetic };
}

function step(id: string): MessageEntry {
  return {
    ...assistant(id),
    parts: [
      {
        type: 'tool',
        id: `part-${id}`,
        messageID: id,
        sessionID: 'session-1',
        tool: 'read',
        callID: `call-${id}`,
        state: {
          status: 'completed',
          input: {},
          output: 'ok',
          title: 'read',
          metadata: {},
          time: { start: 1, end: 2 },
        },
      },
    ],
  };
}

describe('settled history prepends', () => {
  const settled: symbol = Symbol();
  const prompt = user('prompt', [text('p', 'prompt', 'Review')]);
  const retained = [prompt, step('owner'), step('member')];
  function derive(
    snapshots: MessageEntry[],
    previous?: HistoryActivity,
    { presentation = settled, claimed = new Set<string>(), expanded = false, full = false } = {}
  ) {
    const projected = snapshots.map(projectAutomaticActionMessage);
    const published = previous?.groups ?? new Map();
    const visited: string[][] = [];
    const result = deriveHistoryActivity(
      full ? undefined : previous,
      snapshots,
      projected,
      presentation,
      claimed,
      published,
      (entries) => {
        visited.push(entries.map((m) => m.info.id));
        return preserveAssistantActivityGroupKeys(
          getAssistantActivityGroupMap(entries),
          published,
          { claimedKeys: claimed }
        );
      },
      (entries, groups) => {
        visited.push(entries.map((m) => m.info.id));
        return getRenderEmptyMessageIds(entries, groups, () => expanded);
      }
    );
    return { result, projected, visited };
  }

  it('recomputes the split turn through automatic actions and shares only the settled suffix', () => {
    const notice = user('notice', [
      text(
        'n',
        'notice',
        '<shell id="sh_1" state="failed" command="npm test">Failure</shell>',
        true
      ),
    ]);
    const initial = derive([notice, step('continued'), ...retained]);
    const next = [step('older'), ...initial.result.snapshots];
    const { result, projected, visited } = derive(next, initial.result);
    const oracle = derive(next, initial.result, { full: true }).result;
    expect(result.groups).toEqual(oracle.groups);
    expect(result.empty).toEqual(oracle.empty);
    const prefix = ['older', 'notice', 'continued'];
    expect(visited).toEqual([prefix, prefix]);
    expect(result.groups.get('member')).toBe(initial.result.groups.get('member'));
    expect(result.groups.get('continued')![0]!.ownerMessageId).toBe('older');
    expect(result.empty.has('continued')).toBe(true);
    expect(initial.result.empty.has('older')).toBe(false);

    const rows = {
      renderEmpty: result.empty,
      modelChanges: new Set<string>(),
      dialogSummaries: new Set<string>(),
    };
    const layout = (
      entries: readonly MessageEntry[],
      activity: HistoryActivity,
      models: ReadonlySet<string>
    ) =>
      getMessageBlockBoundaryMap(entries, activity.groups, {
        expandedActivityGroup: () => false,
        showThinking: false,
        renderEmptyMessageIds: activity.empty,
        modelChangeMessageIds: models,
      });
    const before = deriveHistoryBoundaries(
      undefined,
      initial.result,
      initial.projected,
      { ...rows, renderEmpty: initial.result.empty },
      (entries) => layout(entries, initial.result, rows.modelChanges)
    );
    const current = deriveHistoryBoundaries(before, result, projected, rows, (entries, ids) => {
      expect(entries).toHaveLength(3);
      return layout(entries, result, ids.modelChanges);
    });
    expect(current.boundaries).toEqual(layout(projected, oracle, rows.modelChanges));
    expect(current.boundaries.get('prompt')).toBe(before.boundaries.get('prompt'));
    const changed = deriveHistoryBoundaries(
      before,
      result,
      projected,
      { ...rows, modelChanges: new Set(['prompt']) },
      (entries, ids) => layout(entries, result, ids.modelChanges)
    );
    expect(changed.boundaries.get('prompt')!.startsBordered).toBe(false);
    expect(current.boundaries.get('prompt')!.startsBordered).toBe(true);
  });

  it('falls back for a changed retained snapshot, expansion, key conflict or missing prompt', () => {
    const { result } = derive(retained);
    const next = [step('older'), ...retained];
    const expanded = derive(next, result, { presentation: Symbol(), expanded: true }).result;
    expect(result.empty.has('member')).toBe(true);
    expect(expanded.empty.has('member')).toBe(false);
    const changed = derive(
      [
        ...next.slice(0, -1),
        { ...assistant('member'), parts: [text('answer', 'member', 'Answer')] },
      ],
      result
    ).result;
    expect(changed.groups.has('member')).toBe(false);
    expect(changed.empty.has('member')).toBe(false);
    const claimed = new Set([result.groups.get('owner')![0]!.key]);
    expect(derive(next, result, { claimed }).result.groups.get('owner')).not.toBe(
      result.groups.get('owner')
    );
    const openTurn = derive([step('first')]).result;
    const extended = derive([step('start'), ...openTurn.snapshots], openTurn).result;
    expect(extended.groups.get('first')![0]!.ownerMessageId).toBe('start');
  });

  it('releases a pinned owner before reusing the same turn on a later prepend', () => {
    const initial = derive(retained).result;
    const group = initial.groups.get('owner')![0]!;
    // During an exit, the summary can be pinned to a later member of the group.
    const pinned = { ...group, ownerMessageId: 'member', ownerPartId: 'part-member' };
    initial.groups.set('owner', [pinned]);
    initial.groups.set('member', [pinned]);
    initial.empty = new Set(['owner']);

    const next = derive([user('older', []), ...retained], initial).result;
    expect(next.groups.get('member')![0]!.ownerMessageId).toBe('owner');
    expect(next.empty).toEqual(new Set(['older', 'member']));
    const again = derive([step('oldest'), ...next.snapshots], next);
    expect(again.visited).toEqual([['oldest'], ['oldest']]);
    expect(again.result.groups.get('member')).toBe(next.groups.get('member'));
  });
});

describe('history segments', () => {
  it('splits at the last prompt that still renders as a user message', () => {
    const prompt = user('user-2', [text('prompt-2', 'user-2', 'Second prompt')]);
    const automatic = user('automatic', [
      text(
        'completion',
        'automatic',
        '<shell id="sh_1" state="failed" command="npm test">Failure</shell>',
        true
      ),
    ]);

    expect(
      getHistorySegmentEnd([
        user('user-1', [text('prompt-1', 'user-1', 'First prompt')]),
        assistant('assistant-1'),
        prompt,
        assistant('assistant-2'),
        automatic,
      ])
    ).toBe(2);
    expect(getHistorySegmentEnd([assistant('assistant-1'), automatic])).toBe(0);
  });

  it('keeps a frozen boundary until enough newer history accumulates', () => {
    const transcript = (turns: number) =>
      Array.from({ length: turns }, (_, turn) => [
        user(`user-${turn}`, [text(`prompt-${turn}`, `user-${turn}`, `Prompt ${turn}`)]),
        assistant(`assistant-${turn}`),
      ]).flat();
    const empty = { entry: null, index: 0 };

    expect(getFrozenSegmentBoundary(transcript(300), 598, empty)).toBe(empty);

    const messages = transcript(1000);
    const frozen = getFrozenSegmentBoundary(messages, 1200, empty);
    expect(frozen.index).toBe(800);
    expect(frozen.entry).toBe(messages[800]);
    expect(getFrozenSegmentBoundary(messages, 1598, frozen)).toBe(frozen);
    expect(getFrozenSegmentBoundary(messages, 1600, frozen).index).toBe(1200);

    const prepended = [assistant('older'), ...messages];
    expect(getFrozenSegmentBoundary(prepended, 1201, frozen).index).toBe(801);
  });

  it('keeps only history-owned streaming state', () => {
    const projection = restrictStreamingProjection(
      {
        partId: 'tail-text',
        text: 'x',
        textByPartId: new Map([
          ['history-text', ''],
          ['tail-text', 'x'],
        ]),
        hiddenPartKeys: new Set(['history\u0000history-text', 'tail\u0000tail-text']),
      },
      new Set(['history-text']),
      new Set(['history'])
    );

    expect(projection).toEqual({
      partId: null,
      text: '',
      textByPartId: new Map([['history-text', '']]),
      hiddenPartKeys: new Set(['history\u0000history-text']),
    });
    expect(
      sameStreamingProjection(projection, {
        ...projection,
        textByPartId: new Map(projection.textByPartId),
        hiddenPartKeys: new Set(projection.hiddenPartKeys),
      })
    ).toBe(true);
    expect(restrictPartKeys(new Set(['tail\u0000part']), new Set(['history'])).size).toBe(0);
  });

  it('merges segment maps in transcript order', () => {
    expect([
      ...mergeSegmentMaps(
        new Map([
          ['history-1', 1],
          ['history-2', 2],
        ]),
        new Map([['tail-1', 3]])
      ).keys(),
    ]).toEqual(['history-1', 'history-2', 'tail-1']);
  });
});
