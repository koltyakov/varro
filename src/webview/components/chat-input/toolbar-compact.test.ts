import { describe, expect, it } from 'vitest';
import {
  TOOLBAR_COMPACT_MODES,
  canToolbarModelEllipsize,
  isToolbarControlCompacted,
  isToolbarControlHidden,
  isToolbarInactiveMicHidden,
  isToolbarProviderIconHidden,
} from './toolbar-compact';

describe('isToolbarControlCompacted', () => {
  it('removes the stop label before compacting other toolbar controls', () => {
    expect(isToolbarControlCompacted('full', 'agent')).toBe(false);
    expect(isToolbarControlCompacted('full', 'reasoning')).toBe(false);
    expect(isToolbarControlCompacted('full', 'stop')).toBe(false);

    expect(isToolbarControlCompacted('compact-provider-limit', 'agent')).toBe(false);
    expect(isToolbarControlCompacted('compact-provider-limit', 'reasoning')).toBe(false);
    expect(isToolbarControlCompacted('compact-provider-limit', 'stop')).toBe(true);

    expect(isToolbarControlCompacted('compact-stop', 'stop')).toBe(true);
    expect(isToolbarControlCompacted('compact-stop', 'agent')).toBe(false);
    expect(isToolbarControlCompacted('compact-stop', 'reasoning')).toBe(false);

    expect(isToolbarControlCompacted('compact-agent', 'agent')).toBe(true);
    expect(isToolbarControlCompacted('compact-agent', 'reasoning')).toBe(false);
    expect(isToolbarControlCompacted('compact-agent', 'stop')).toBe(true);

    expect(isToolbarControlCompacted('compact-reasoning', 'agent')).toBe(true);
    expect(isToolbarControlCompacted('compact-reasoning', 'reasoning')).toBe(true);
    expect(isToolbarControlCompacted('compact-reasoning', 'stop')).toBe(true);

    expect(isToolbarControlCompacted('truncate-model', 'agent')).toBe(true);
    expect(isToolbarControlCompacted('truncate-model', 'reasoning')).toBe(true);
    expect(isToolbarControlCompacted('truncate-model', 'stop')).toBe(true);
  });
});

describe('model button compaction', () => {
  it('compacts labels, then hides the provider icon, then truncates the model name', () => {
    const firstMode = (matches: (mode: (typeof TOOLBAR_COMPACT_MODES)[number]) => boolean) =>
      TOOLBAR_COMPACT_MODES.find(matches);

    expect(firstMode((mode) => isToolbarControlCompacted(mode, 'agent'))).toBe('compact-agent');
    expect(firstMode((mode) => isToolbarControlCompacted(mode, 'reasoning'))).toBe(
      'compact-reasoning'
    );
    expect(firstMode(isToolbarProviderIconHidden)).toBe('hide-provider-icon');
    expect(firstMode(canToolbarModelEllipsize)).toBe('truncate-model');
    const labelStart = TOOLBAR_COMPACT_MODES.indexOf('compact-agent');
    expect(TOOLBAR_COMPACT_MODES.slice(labelStart, labelStart + 4)).toEqual([
      'compact-agent',
      'compact-reasoning',
      'hide-provider-icon',
      'truncate-model',
    ]);
  });

  it('keeps the icon hidden and the name truncatable in every tighter mode', () => {
    const tighterModes = TOOLBAR_COMPACT_MODES.slice(
      TOOLBAR_COMPACT_MODES.indexOf('truncate-model')
    );
    expect(tighterModes.every(isToolbarProviderIconHidden)).toBe(true);
    expect(tighterModes.every(canToolbarModelEllipsize)).toBe(true);
  });
});

describe('isToolbarControlHidden', () => {
  it('does not hide controls during label compaction or model truncation', () => {
    expect(isToolbarControlHidden('compact-provider-limit', 'permission')).toBe(false);
    expect(isToolbarControlHidden('compact-agent', 'permission')).toBe(false);
    expect(isToolbarControlHidden('compact-reasoning', 'permission')).toBe(false);
    expect(isToolbarControlHidden('truncate-model', 'permission')).toBe(false);
    expect(isToolbarControlHidden('compact-provider-limit', 'send')).toBe(false);
    expect(isToolbarControlHidden('compact-stop', 'permission')).toBe(false);
    expect(isToolbarControlHidden('compact-stop', 'send')).toBe(false);
  });

  it('hides controls in the requested order as the toolbar gets tighter', () => {
    expect(isToolbarControlHidden('full', 'permission')).toBe(false);

    expect(isToolbarControlHidden('hide-permission', 'permission')).toBe(true);
    expect(isToolbarControlHidden('hide-permission', 'mic')).toBe(false);

    expect(isToolbarControlHidden('hide-mic', 'mic')).toBe(true);
    expect(isToolbarControlHidden('hide-mic', 'attachments')).toBe(false);

    expect(isToolbarControlHidden('hide-attachments', 'attachments')).toBe(true);
    expect(isToolbarControlHidden('hide-attachments', 'send')).toBe(false);

    expect(isToolbarControlHidden('compact-stop', 'send')).toBe(false);
    expect(isToolbarControlHidden('compact-stop', 'stop')).toBe(false);

    expect(isToolbarControlHidden('hide-send', 'send')).toBe(true);
    expect(isToolbarControlHidden('hide-send', 'reasoning')).toBe(false);

    expect(isToolbarControlHidden('hide-reasoning', 'reasoning')).toBe(true);
    expect(isToolbarControlHidden('hide-reasoning', 'agent')).toBe(false);

    expect(isToolbarControlHidden('hide-agent', 'agent')).toBe(true);
    expect(isToolbarControlHidden('hide-agent', 'stop')).toBe(false);

    expect(isToolbarControlHidden('hide-stop', 'stop')).toBe(true);
    expect(isToolbarControlHidden('hide-stop', 'context')).toBe(false);

    expect(isToolbarControlHidden('hide-context', 'context')).toBe(true);
  });

  it('hides an inactive mic before compacting anything else', () => {
    expect(isToolbarInactiveMicHidden('full')).toBe(false);
    expect(TOOLBAR_COMPACT_MODES[1]).toBe('hide-inactive-mic');
    expect(TOOLBAR_COMPACT_MODES.slice(1).every(isToolbarInactiveMicHidden)).toBe(true);
    expect(isToolbarControlHidden('hide-inactive-mic', 'mic')).toBe(false);
    expect(isToolbarControlCompacted('hide-inactive-mic', 'stop')).toBe(false);
  });

  it('keeps the full hide set in tight mode', () => {
    expect(isToolbarControlHidden('tight', 'permission')).toBe(true);
    expect(isToolbarControlHidden('tight', 'attachments')).toBe(true);
    expect(isToolbarControlHidden('tight', 'send')).toBe(true);
    expect(isToolbarControlHidden('tight', 'reasoning')).toBe(true);
    expect(isToolbarControlHidden('tight', 'agent')).toBe(true);
    expect(isToolbarControlHidden('tight', 'stop')).toBe(true);
    expect(isToolbarControlHidden('tight', 'context')).toBe(true);
  });
});
