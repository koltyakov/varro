import { flush as flushSolid, createSignal } from 'solid-js';
import { storePath } from '@solidjs/signals';
import cubeIcon from 'iconoir/icons/cube.svg';
import binocularSvg from 'iconoir/icons/binocular.svg?raw';
import cubeScanSolidSvg from 'iconoir/icons/cube-scan-solid.svg?raw';
import { render, type JSX } from '@solidjs/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelPricing, WebviewMessage } from '../../../shared/protocol';
import type { Agent, Provider } from '../../types';
import { flashSolidIcon, openNewWindowIcon } from '../../lib/ui-icons';
import { client } from '../../lib/client';
import { formatAgentLabel } from '../../lib/format';
import { setState, state } from '../../lib/state';
import { STORAGE_KEYS } from '../../lib/state-storage';
import { toCssUrl } from '../UiIcon';
import { DEFAULT_TOOLTIP_DELAY } from '../Tooltip';
import { QUEUE_ONLY_SELECTION_TOOLTIP } from './active-turn-selection';
import { AGENT_PICKER_SEARCH_MIN_AGENTS } from './agent-picker-groups';
import type { AgentPickerModel } from './agent-picker-groups';
import {
  AgentPicker,
  FormattedModelName,
  ModelPickerButton,
  PermissionModePicker,
  ProviderLimitChip,
  VariantPicker,
  WorkspacePicker,
} from './ToolbarPickers';

// Exercise the lazy catalog update without transforming every Iconoir SVG in
// this component test. The real catalog is covered in agent-icon-catalog.test.ts.
// oxlint-disable-next-line anti-slop/no-module-mocking -- Keep the lazy asset boundary while limiting this component test to two real SVG fixtures.
vi.mock('../../lib/agent-icon-catalog', () => ({
  getCatalogIcon(name: string): string | undefined {
    const svg =
      name === 'binocular'
        ? binocularSvg
        : name === 'cube-scan-solid'
          ? cubeScanSolidSvg
          : undefined;
    return svg === undefined ? undefined : `data:image/svg+xml,${encodeURIComponent(svg)}`;
  },
}));

let container: HTMLDivElement | null = null;
let cleanup: (() => void) | undefined;

function renderAndFlush(code: () => JSX.Element) {
  cleanup = render(code, container!);
  flushSolid();
}

function repoFolders() {
  return [
    { name: 'Repo A', path: '/repo-a' },
    { name: 'Repo B', path: '/repo-b' },
  ];
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    top,
    left,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  };
}

function flushMicrotasks() {
  return Promise.resolve().then(() => Promise.resolve());
}

function createAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    name: 'planner',
    mode: 'subagent',
    builtIn: true,
    permission: {
      edit: 'ask',
      bash: {},
    },
    tools: {},
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(client.config, 'modelPricing').mockResolvedValue(null);
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container?.remove();
  flushSolid();
  container = null;
  Reflect.deleteProperty(window, '__sendToExtension');
  flushSolid();
  vi.restoreAllMocks();
  flushSolid();
  vi.useRealTimers();
});

describe('ToolbarPickers', () => {
  it('only abbreviates workspace names with more than two words', () => {
    const [selectedPath, setSelectedPath] = createSignal('/jira-stats-tj');
    renderAndFlush(() => (
      <WorkspacePicker
        folders={[
          { name: 'jira-stats-tj', path: '/jira-stats-tj' },
          { name: 'MyDotNetProject', path: '/MyDotNetProject' },
          { name: 'gosip', path: '/gosip' },
          { name: 'Drop Box', path: '/Drop Box' },
        ]}
        selectedPath={selectedPath()}
        showPicker={true}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    expect(container?.querySelector('.workspace-picker-abbreviation')?.textContent).toBe('jst');
    expect(
      [...(container?.querySelectorAll('.workspace-name-initial') ?? [])].map(
        (initial) => initial.textContent
      )
    ).toEqual(['j', 's', 't']);
    setSelectedPath('/MyDotNetProject');
    flushSolid();
    expect(container?.querySelector('.workspace-picker-abbreviation')?.textContent).toBe('mdnp');
    expect(
      [...(container?.querySelectorAll('.workspace-name-initial') ?? [])].map(
        (initial) => initial.textContent
      )
    ).toEqual(['M', 'D', 'N', 'P']);
    setSelectedPath('/gosip');
    flushSolid();
    expect(container?.querySelector('.workspace-picker-abbreviation')?.textContent).toBe('gosip');
    expect(container?.querySelectorAll('.workspace-name-initial')).toHaveLength(0);
    setSelectedPath('/Drop Box');
    flushSolid();
    expect(container?.querySelector('.workspace-picker-abbreviation')?.textContent).toBe(
      'Drop Box'
    );
    expect(container?.querySelectorAll('.workspace-name-initial')).toHaveLength(0);
  });

  it('indexes duplicate abbreviations in VS Code workspace order', () => {
    const [selectedPath, setSelectedPath] = createSignal('/jira-stats-tool');
    renderAndFlush(() => (
      <WorkspacePicker
        folders={[
          { name: 'jira-stats-tool', path: '/jira-stats-tool' },
          { name: 'jobs-service-test', path: '/jobs-service-test' },
          { name: 'java-script-tools', path: '/java-script-tools' },
        ]}
        selectedPath={selectedPath()}
        showPicker={false}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    expect(container?.querySelector('.workspace-picker-abbreviation')?.textContent).toBe('jst1');
    setSelectedPath('/jobs-service-test');
    flushSolid();
    expect(container?.querySelector('.workspace-picker-abbreviation')?.textContent).toBe('jst2');
    setSelectedPath('/java-script-tools');
    flushSolid();
    expect(container?.querySelector('.workspace-picker-abbreviation')?.textContent).toBe('jst3');
  });

  it('announces the selected workspace and marks its option as current', () => {
    renderAndFlush(() => (
      <WorkspacePicker
        folders={repoFolders()}
        selectedPath="/repo-b"
        showPicker={true}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    expect(container?.querySelector('.workspace-picker-button')?.getAttribute('aria-label')).toBe(
      'Selected workspace: Repo B'
    );
    expect(
      container?.querySelector('[data-workspace-path="/repo-b"]')?.getAttribute('aria-current')
    ).toBe('true');
  });

  it('gives the all-folders option a secondary folder count', () => {
    renderAndFlush(() => (
      <WorkspacePicker
        folders={repoFolders()}
        selectedPath={null}
        showPicker={true}
        allLabel="All folders"
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onSelectAll={vi.fn()}
      />
    ));

    const allFolders = container?.querySelector('.workspace-popover-all');
    expect(allFolders?.querySelector('.workspace-popover-name')?.textContent).toBe('All folders');
    expect(allFolders?.querySelector('.workspace-popover-path')?.textContent).toBe(
      '2 workspace folders'
    );
  });

  it('uses a folder count for the workspace tooltip and a path for folder tooltips', async () => {
    vi.useFakeTimers();
    const [selectedPath, setSelectedPath] = createSignal<string | null>(null);
    renderAndFlush(() => (
      <WorkspacePicker
        folders={repoFolders()}
        selectedPath={selectedPath()}
        showPicker={false}
        allLabel="Workspace"
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onSelectAll={vi.fn()}
      />
    ));

    const button = container?.querySelector('.workspace-picker-button');
    button?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    await vi.advanceTimersByTimeAsync(DEFAULT_TOOLTIP_DELAY);
    flushSolid();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('2 folders in workspace');

    button?.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    setSelectedPath('/repo-b');
    flushSolid();
    button?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    await vi.advanceTimersByTimeAsync(DEFAULT_TOOLTIP_DELAY);
    flushSolid();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('/repo-b');
  });

  it('marks an equivalent UNC workspace spelling as selected', () => {
    renderAndFlush(() => (
      <WorkspacePicker
        folders={[{ name: 'Varro', path: '\\\\BuildServer\\Projects\\Varro' }]}
        selectedPath="//buildserver/PROJECTS/varro/"
        showPicker={true}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    expect(container?.querySelector('.workspace-picker-button')?.getAttribute('aria-label')).toBe(
      'Selected workspace: Varro'
    );
    expect(container?.querySelector('.toolbar-popover-item')?.getAttribute('aria-current')).toBe(
      'true'
    );
  });

  it('shows a workspace path title only when the path is truncated', async () => {
    renderAndFlush(() => (
      <WorkspacePicker
        folders={[
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/a/long/path/to/repo-b' },
        ]}
        selectedPath="/repo-a"
        showPicker={true}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));
    const path = container?.querySelector<HTMLElement>(
      '[data-workspace-path="/a/long/path/to/repo-b"] .workspace-popover-path'
    );
    let clientWidth = 200;
    vi.spyOn(path!, 'scrollWidth', 'get').mockReturnValue(160);
    vi.spyOn(path!, 'clientWidth', 'get').mockImplementation(() => clientWidth);
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await flushMicrotasks();
    flushSolid();
    expect(path?.getAttribute('title')).toBeNull();

    clientWidth = 100;
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await flushMicrotasks();
    flushSolid();
    expect(path?.getAttribute('title')).toBe('/a/long/path/to/repo-b');

    clientWidth = 200;
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await flushMicrotasks();
    flushSolid();
    expect(path?.getAttribute('title')).toBeNull();
  });

  it('uses one resize observer for the workspace popup', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let observerCount = 0;
    class ResizeObserverSpy {
      constructor(_callback: ResizeObserverCallback) {
        observerCount += 1;
      }
      observe() {}
      disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      writable: true,
      value: ResizeObserverSpy,
    });

    try {
      renderAndFlush(() => (
        <WorkspacePicker
          folders={Array.from({ length: 20 }, (_, index) => ({
            name: `Repo ${index}`,
            path: `/repo-${index}`,
          }))}
          selectedPath={null}
          showPicker={true}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
        />
      ));
      await flushMicrotasks();
      flushSolid();
      expect(observerCount).toBe(1);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('aligns the workspace popup and resizes it to the available boundary width', async () => {
    const boundary = document.createElement('div');
    const boundaryRect = vi
      .spyOn(boundary, 'getBoundingClientRect')
      .mockReturnValue(rect(24, 0, 296, 100));

    renderAndFlush(() => (
      <WorkspacePicker
        boundaryRef={boundary}
        alignTo="left"
        folders={repoFolders()}
        selectedPath="/repo-a"
        showPicker={true}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));
    await flushMicrotasks();
    flushSolid();

    const popup = container?.querySelector<HTMLElement>('.toolbar-popover');
    expect(popup?.style.left).toBe('24px');
    expect(popup?.style.width).toBe('296px');

    boundaryRect.mockReturnValue(rect(24, 0, 180, 100));
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(popup?.style.width).toBe('180px');
  });

  it('renders the permission picker title, selection, and click handlers', () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const parentClick = vi.fn();
    let buttonRef: HTMLButtonElement | undefined;
    let popoverRef: HTMLDivElement | undefined;

    renderAndFlush(() => (
      <div onClick={parentClick}>
        <PermissionModePicker
          buttonRef={(el) => {
            buttonRef = el;
          }}
          popoverRef={(el) => {
            popoverRef = el;
          }}
          mode="default"
          showPicker={true}
          onToggle={onToggle}
          onSelect={onSelect}
        />
      </div>
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker.icon-only');
    const options = container?.querySelectorAll<HTMLButtonElement>('.toolbar-popover-item') ?? [];

    expect(toggleButton?.getAttribute('aria-label')).toBe('Default permissions');
    expect(toggleButton?.getAttribute('title')).toBeNull();
    expect(buttonRef).toBe(toggleButton);
    expect(popoverRef).toBe(container?.querySelector('.toolbar-popover'));
    expect(options).toHaveLength(3);
    expect(options[0]?.className).toContain('selected');
    expect(options[0]?.textContent).toContain('Default (OpenCode config-based)');
    expect(options[1]?.className).not.toContain('selected');

    toggleButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    for (const [name, mode] of [
      ['Full access', 'full'],
      ['Default', 'default'],
      ['Auto approve', 'auto'],
    ] as const) {
      onSelect.mockClear();
      const option = [...options].find((item) => item.textContent?.startsWith(name));
      option?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      flushSolid();
      expect(onSelect, name).toHaveBeenCalledExactlyOnceWith(mode);
    }
    popoverRef?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(onToggle).toHaveBeenCalledOnce();
    expect(parentClick).toHaveBeenCalledTimes(1);
  });

  it('opens the permission guide from the picker header', () => {
    const send = vi.fn<(message: WebviewMessage) => void>();
    Reflect.set(window, '__sendToExtension', send);
    flushSolid();

    renderAndFlush(() => (
      <PermissionModePicker
        mode="default"
        showPicker={true}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    const learnMore = container?.querySelector<HTMLButtonElement>('.permission-mode-learn-more');
    const externalIcon = learnMore?.querySelector<HTMLElement>('.ui-icon');
    expect(learnMore?.textContent).toContain('Learn More');
    expect(externalIcon?.style.getPropertyValue('--ui-icon-mask')).toBe(
      toCssUrl(openNewWindowIcon)
    );

    learnMore?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open-external',
      payload: { url: 'https://github.com/koltyakov/varro/blob/main/docs/permissions.md' },
    });
  });

  it.each(['auto', 'full'] as const)('hides permission settings in %s mode', (mode) => {
    renderAndFlush(() => (
      <PermissionModePicker
        mode={mode}
        showPicker={false}
        showLabel={true}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    expect(container?.querySelector('.permission-mode-settings-button')).toBeNull();
  });

  it('uses the auto-approve title when selected', () => {
    renderAndFlush(() => (
      <PermissionModePicker mode="auto" showPicker={false} onToggle={vi.fn()} onSelect={vi.fn()} />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker.icon-only');

    expect(toggleButton?.getAttribute('aria-label')).toBe('Auto-approve permissions');
  });

  it('shows active reviews and the five latest completed auto-approve activities', () => {
    const onToggle = vi.fn();
    renderAndFlush(() => (
      <PermissionModePicker
        mode="auto"
        activity={[
          {
            permissionId: 'old',
            status: 'auto-approved',
            title: 'old completed request',
            createdAt: 0,
          },
          {
            permissionId: 'one',
            status: 'reviewing',
            title: 'npm test',
            createdAt: 1,
          },
          {
            permissionId: 'two',
            status: 'auto-approved',
            title: 'edit src/app.ts',
            detail: 'Workspace file edit.',
            createdAt: 2,
          },
          {
            permissionId: 'three',
            status: 'approval-required',
            title: 'external_directory /tmp/*',
            detail: 'Outside the workspace.',
            reviewer: 'TypeSafe / Jev latest',
            createdAt: 3,
          },
          {
            permissionId: 'four',
            status: 'auto-review-failed',
            title: 'npm publish',
            detail: 'Matches a prior rejection.',
            createdAt: 4,
          },
          {
            permissionId: 'five',
            status: 'manually-approved',
            title: 'npm install',
            createdAt: 5,
          },
          {
            permissionId: 'six',
            status: 'manually-rejected',
            title: 'rm -rf build',
            createdAt: 6,
          },
        ]}
        judgeModel={{ providerName: 'OpenAI', modelName: 'GPT-5.6' }}
        showPicker={false}
        showLabel={true}
        onToggle={onToggle}
        onSelect={vi.fn()}
      />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.permission-mode-button');
    const activity = container?.querySelector<HTMLElement>('.permission-activity');
    const dots = activity?.querySelectorAll<HTMLElement>('.permission-activity-item') ?? [];
    expect(dots).toHaveLength(6);
    expect(toggleButton?.contains(activity ?? null)).toBe(false);
    expect(activity?.previousElementSibling?.contains(toggleButton ?? null)).toBe(true);
    expect(dots[0]?.className).toContain('reviewing');
    expect(dots[1]?.className).toContain('auto-approved');
    expect(dots[2]?.className).toContain('approval-required');
    expect(dots[3]?.className).toContain('auto-review-failed');
    expect(dots[4]?.className).toContain('manually-approved');
    expect(dots[5]?.className).toContain('manually-rejected');
    expect(dots[1]?.title).toBe('Auto-approved: edit src/app.ts. Workspace file edit.');
    expect(dots[2]?.title).toBe(
      'Manual approval requested: external_directory /tmp/*. Outside the workspace.\nReviewer: TypeSafe / Jev latest'
    );
    expect(toggleButton?.getAttribute('aria-label')).toBe(
      'Auto-approve permissions - OpenAI / GPT-5.6'
    );

    activity?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('omits the activity strip when no permission activity exists', () => {
    renderAndFlush(() => (
      <PermissionModePicker
        mode="auto"
        activity={[]}
        showPicker={false}
        showLabel={true}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    expect(container?.querySelector('.permission-activity')).toBeNull();
  });

  it('explains full access when the permission picker is closed', async () => {
    vi.useFakeTimers();
    renderAndFlush(() => (
      <PermissionModePicker mode="full" showPicker={false} onToggle={vi.fn()} onSelect={vi.fn()} />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker.icon-only');

    expect(toggleButton?.getAttribute('aria-label')).toBe('Full access permissions');
    expect(container?.querySelector('.toolbar-popover')).toBeNull();

    toggleButton?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    await vi.advanceTimersByTimeAsync(1500);
    flushSolid();

    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Full access: Allow commands and edits without prompts.'
    );
  });

  it('renders a labeled permission button when requested', () => {
    renderAndFlush(() => (
      <PermissionModePicker
        mode="default"
        showPicker={false}
        showLabel={true}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.permission-mode-button');

    expect(toggleButton?.className).not.toContain('icon-only');
    expect(toggleButton?.textContent).toContain('Default');
    expect(toggleButton?.textContent).not.toContain('Recovering');
    expect(toggleButton?.textContent).not.toContain('OpenCode config-based');
  });

  it('limits the permission popover to the input frame', async () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(600);
    let boundary: HTMLDivElement | undefined;
    renderAndFlush(() => (
      <div
        ref={(el) => {
          boundary = el;
        }}
        class="chat-input-frame"
      >
        <PermissionModePicker
          boundaryRef={boundary}
          mode="default"
          showPicker={true}
          showLabel={true}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
        />
      </div>
    ));
    const popup = container?.querySelector<HTMLElement>('.permission-mode-popover');
    const parent = popup?.parentElement;
    vi.spyOn(popup!, 'offsetParent', 'get').mockReturnValue(parent ?? null);
    vi.spyOn(boundary!, 'getBoundingClientRect').mockReturnValue({
      ...boundary!.getBoundingClientRect(),
      left: 100,
      right: 350,
    });
    vi.spyOn(parent!, 'getBoundingClientRect').mockReturnValue({
      ...parent!.getBoundingClientRect(),
      left: 300,
      right: 340,
    });
    vi.spyOn(popup!, 'scrollWidth', 'get').mockReturnValue(320);
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(popup?.style.width).toBe('250px');
    expect(popup?.style.left).toBe('-200px');
  });

  it('aligns permissions to its trigger and centers it when space is limited', async () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(700);
    let boundary: HTMLDivElement | undefined;
    renderAndFlush(() => (
      <div
        ref={(el) => {
          boundary = el;
        }}
      >
        <PermissionModePicker
          boundaryRef={boundary}
          alignToTriggerWhenPossible={true}
          mode="default"
          showPicker={true}
          showLabel={true}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
        />
      </div>
    ));
    const popup = container?.querySelector<HTMLElement>('.permission-mode-popover');
    const parent = popup?.parentElement;
    vi.spyOn(popup!, 'offsetParent', 'get').mockReturnValue(parent ?? null);
    const boundaryRect = vi.spyOn(boundary!, 'getBoundingClientRect').mockReturnValue({
      ...boundary!.getBoundingClientRect(),
      left: 100,
      right: 500,
    });
    vi.spyOn(parent!, 'getBoundingClientRect').mockReturnValue({
      ...parent!.getBoundingClientRect(),
      left: 300,
      right: 400,
    });
    vi.spyOn(popup!, 'scrollWidth', 'get').mockReturnValue(288);
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(popup?.style.width).toBe('288px');
    expect(popup?.style.left).toBe('-144px');

    boundaryRect.mockReturnValue({
      ...boundary!.getBoundingClientRect(),
      left: 100,
      right: 700,
    });
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(popup?.style.left).toBe('0px');
  });

  it('renders the agent picker state and forwards hover and selection', () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const onFocusIndex = vi.fn();
    const agents = [
      createAgent({ name: 'planner', description: 'Plans work' }),
      createAgent({ name: 'reviewer', description: 'Reviews work' }),
    ];

    renderAndFlush(() => (
      <AgentPicker
        agents={agents}
        selectedAgent="reviewer"
        selectedLabel="Reviewer"
        focusIndex={0}
        showPicker={true}
        getLabel={(agent) => agent.name.toUpperCase()}
        getDetail={(agent) => agent.description ?? 'No description'}
        onToggle={onToggle}
        onSelect={onSelect}
        onFocusIndex={onFocusIndex}
      />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker');
    const options =
      container?.querySelectorAll<HTMLButtonElement>('.agent-popover .toolbar-popover-item') ?? [];

    expect(toggleButton?.getAttribute('aria-label')).toBe('Select agent');
    expect(toggleButton?.textContent).toContain('Reviewer');
    expect(toggleButton?.classList.contains('plan-agent-selected')).toBe(false);
    expect(options).toHaveLength(2);
    expect(options[0]?.className).toContain('keyboard-focus');
    expect(options[1]?.className).toContain('selected');
    expect(options[0]?.textContent).toContain('PLANNER');
    expect(options[1]?.textContent).toContain('Reviews work');
    expect(options[1]?.querySelector('.text-vscode-muted')?.className).toContain('font-normal');

    toggleButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    options[0]?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    options[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(onToggle).toHaveBeenCalledOnce();
    expect(onFocusIndex).toHaveBeenCalledWith(0);
    expect(onSelect).toHaveBeenCalledWith(agents[0]);
  });

  it('marks the agent picker trigger when Plan is selected', () => {
    renderAndFlush(() => (
      <AgentPicker
        agents={[createAgent({ name: 'plan' })]}
        selectedAgent="plan"
        selectedLabel="Plan"
        focusIndex={0}
        showPicker={false}
        getLabel={(agent) => agent.name}
        getDetail={(agent) => agent.description ?? 'No description'}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onFocusIndex={vi.fn()}
      />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker');

    expect(toggleButton?.classList.contains('plan-agent-selected')).toBe(true);
  });

  it('uses built-in agent icons in options and compact values', () => {
    const agents = [
      createAgent({ name: 'build', mode: 'primary' }),
      createAgent({ name: 'ask', mode: 'primary', builtIn: false }),
      createAgent({ name: 'plan', mode: 'primary' }),
      createAgent({ name: 'reviewer', mode: 'primary', builtIn: false }),
    ];

    renderAndFlush(() => (
      <AgentPicker
        agents={agents}
        selectedAgent="ask"
        selectedLabel="A"
        compact={true}
        focusIndex={0}
        showPicker={true}
        getLabel={(agent) => agent.name}
        getDetail={(agent) => agent.description ?? 'No description'}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onFocusIndex={vi.fn()}
      />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker');
    const options = container?.querySelectorAll('.agent-popover .toolbar-popover-item') ?? [];

    expect(toggleButton?.querySelector('.agent-picker-value-icon')).not.toBeNull();
    expect(toggleButton?.querySelector('.toolbar-picker-label')).toBeNull();
    expect(options[0]?.querySelector('.agent-picker-option-icon')).not.toBeNull();
    expect(options[1]?.querySelector('.agent-picker-option-icon')).not.toBeNull();
    expect(options[2]?.querySelector('.agent-picker-option-icon')).not.toBeNull();
    expect(options[3]?.querySelector('.agent-picker-option-icon')).not.toBeNull();
    expect(
      options[0]
        ?.querySelector('.agent-picker-option-label')
        ?.lastElementChild?.classList.contains('agent-picker-option-icon')
    ).toBe(true);
  });

  it('keeps built-in agent icons out of full-size values', () => {
    renderAndFlush(() => (
      <AgentPicker
        agents={[createAgent({ name: 'build', mode: 'primary' })]}
        selectedAgent="build"
        selectedLabel="Build"
        compact={false}
        focusIndex={0}
        showPicker={false}
        getLabel={(agent) => agent.name}
        getDetail={(agent) => agent.description ?? 'No description'}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onFocusIndex={vi.fn()}
      />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker');
    expect(toggleButton?.querySelector('.agent-picker-value-icon')).toBeNull();
    expect(toggleButton?.querySelector('.toolbar-picker-label')?.textContent).toBe('Build');
  });

  it.each([undefined, 'not-an-icon', '../../cube', 42])(
    'uses the cube fallback for a custom agent with icon %s',
    (icon) => {
      renderAndFlush(() => (
        <AgentPicker
          agents={[
            createAgent({ name: 'reviewer', mode: 'primary', builtIn: false, options: { icon } }),
          ]}
          selectedAgent="reviewer"
          selectedLabel="R"
          compact={true}
          focusIndex={0}
          showPicker={false}
          getLabel={(agent) => agent.name}
          getDetail={(agent) => agent.description ?? 'No description'}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
          onFocusIndex={vi.fn()}
        />
      ));

      const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker');
      expect(
        toggleButton
          ?.querySelector<HTMLElement>('.agent-picker-value-icon')
          ?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(cubeIcon));
      expect(toggleButton?.querySelector('.toolbar-picker-label')).toBeNull();
    }
  );

  it('updates configured icons in the compact value and picker options after loading', async () => {
    const [icon, setIcon] = createSignal('binocular');
    renderAndFlush(() => (
      <AgentPicker
        agents={[createAgent({ name: 'build', options: { icon: icon() } })]}
        selectedAgent="build"
        selectedLabel="B"
        compact={true}
        focusIndex={0}
        showPicker={true}
        getLabel={(agent) => agent.name}
        getDetail={() => ''}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onFocusIndex={vi.fn()}
      />
    ));

    await vi.dynamicImportSettled();
    flushSolid();

    for (const [name, svg] of [
      ['binocular', binocularSvg],
      ['cube-scan-solid', cubeScanSolidSvg],
    ] as const) {
      setIcon(name);
      flushSolid();
      await vi.waitFor(() => {
        const sources = [
          container?.querySelector<HTMLElement>('.agent-picker-value-icon'),
          container?.querySelector<HTMLElement>('.agent-picker-option-icon'),
        ].map((element) => element?.style.getPropertyValue('--ui-icon-mask'));
        expect(sources[0]).toBe(toCssUrl(`data:image/svg+xml,${encodeURIComponent(svg)}`));
        expect(sources[1]).toBe(sources[0]);
      });
      flushSolid();
    }
  });

  it.each([false, true])(
    'shows the agent description with queue-only note %s',
    async (queueOnly) => {
      vi.useFakeTimers();
      renderAndFlush(() => (
        <AgentPicker
          agents={[createAgent({ name: 'reviewer', description: 'Reviews work' })]}
          selectedAgent="reviewer"
          selectedLabel="Reviewer"
          queueOnly={queueOnly}
          focusIndex={0}
          showPicker={false}
          getLabel={(agent) => agent.name}
          getDetail={(agent) => agent.description ?? 'No description'}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
          onFocusIndex={vi.fn()}
        />
      ));

      const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker');
      toggleButton?.dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();
      await vi.advanceTimersByTimeAsync(1500);
      flushSolid();

      const tooltip = document.querySelector('[role="tooltip"]');
      expect(tooltip?.querySelector('.agent-picker-tooltip-title')?.textContent).toBe('Reviewer');
      expect(tooltip?.querySelector('.agent-picker-tooltip-detail')?.textContent).toBe(
        'Reviews work'
      );
      expect(tooltip?.querySelector('[role="separator"]') !== null).toBe(queueOnly);
      if (queueOnly)
        expect(tooltip?.querySelector('[role="separator"]')?.nextElementSibling?.textContent).toBe(
          QUEUE_ONLY_SELECTION_TOOLTIP
        );
    }
  );

  it.each([
    ['mouseenter', 'mouseleave', 1024],
    ['focus', 'blur', 1024],
    ['mouseenter', 'mouseleave', 200],
    ['focus', 'blur', 200],
  ] as const)(
    'shows agent details immediately on %s and hides on %s at viewport width %i',
    (showEvent, hideEvent, viewportWidth) => {
      vi.useFakeTimers();
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(viewportWidth);
      const description =
        'Investigates the codebase and provides a detailed review without changing files';
      renderAndFlush(() => (
        <AgentPicker
          agents={[createAgent({ name: 'reviewer', description })]}
          selectedAgent="reviewer"
          selectedLabel="Reviewer"
          focusIndex={0}
          showPicker={true}
          getLabel={(agent) => agent.name}
          getDetail={(agent) => agent.description ?? 'No description'}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
          onFocusIndex={vi.fn()}
        />
      ));

      const option = container?.querySelector<HTMLButtonElement>(
        '.agent-popover .toolbar-popover-item'
      );
      const detail = option?.querySelector<HTMLElement>('.text-vscode-muted');
      Object.defineProperties(detail!, {
        clientWidth: { configurable: true, value: 120 },
        scrollWidth: { configurable: true, value: 300 },
      });
      option?.dispatchEvent(new Event(showEvent));
      flushSolid();

      const details = document.querySelector('.agent-picker-details');
      expect(details?.querySelector('.agent-picker-details-description')?.textContent).toBe(
        description
      );
      expect(details?.querySelector('dl')).toBeNull();

      option?.dispatchEvent(new Event(hideEvent));
      flushSolid();
      expect(document.querySelector('.agent-picker-details')).toBeNull();
    }
  );

  it.each([
    [true, 'Investigates the codebase and reviews changes'],
    [false, null],
  ])(
    'details a configured model and shows a truncated description %s',
    (truncated, description) => {
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1024);
      renderAndFlush(() => (
        <AgentPicker
          agents={[
            createAgent({
              name: 'reviewer',
              description: 'Investigates the codebase and reviews changes',
            }),
          ]}
          selectedAgent="reviewer"
          selectedLabel="Reviewer"
          focusIndex={0}
          showPicker={true}
          getLabel={(agent) => agent.name}
          getDetail={(agent) => agent.description ?? 'No description'}
          getModel={() => ({
            providerID: 'openai',
            providerName: 'OpenAI',
            name: 'GPT-4.1',
            reasoning: null,
            available: true,
          })}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
          onFocusIndex={vi.fn()}
        />
      ));

      const option = container?.querySelector<HTMLButtonElement>(
        '.agent-popover .toolbar-popover-item'
      );
      const detail = option?.querySelector<HTMLElement>('.text-vscode-muted');
      Object.defineProperties(detail!, {
        clientWidth: { configurable: true, value: 120 },
        scrollWidth: { configurable: true, value: truncated ? 300 : 120 },
      });
      option?.dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();

      const details = document.querySelector('.agent-picker-details');
      expect(details?.querySelector('.agent-picker-details-description')?.textContent ?? null).toBe(
        description
      );
      expect(Array.from(details?.querySelectorAll('dd') ?? [], (item) => item.textContent)).toEqual(
        ['OpenAI', 'GPT-4.1', 'Default']
      );
    }
  );

  it('does not show agent details when its description fits', () => {
    renderAndFlush(() => (
      <AgentPicker
        agents={[createAgent({ name: 'reviewer', description: 'Reviews work' })]}
        selectedAgent="reviewer"
        selectedLabel="Reviewer"
        focusIndex={0}
        showPicker={true}
        getLabel={(agent) => agent.name}
        getDetail={(agent) => agent.description ?? 'No description'}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onFocusIndex={vi.fn()}
      />
    ));

    const option = container?.querySelector<HTMLButtonElement>(
      '.agent-popover .toolbar-popover-item'
    );
    const detail = option?.querySelector<HTMLElement>('.text-vscode-muted');
    Object.defineProperties(detail!, {
      clientWidth: { configurable: true, value: 120 },
      scrollWidth: { configurable: true, value: 120 },
    });
    option?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();

    expect(document.querySelector('.agent-picker-details')).toBeNull();
  });

  it('limits the agent popover to the input host', async () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(600);
    renderAndFlush(() => (
      <div class="chat-input-container">
        <AgentPicker
          agents={[createAgent()]}
          selectedAgent="planner"
          selectedLabel="Planner"
          focusIndex={0}
          showPicker={true}
          getLabel={(agent) => agent.name}
          getDetail={(agent) => agent.description ?? 'No description'}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
          onFocusIndex={vi.fn()}
        />
      </div>
    ));
    const boundary = container?.querySelector<HTMLElement>('.chat-input-container');
    const popup = container?.querySelector<HTMLElement>('.agent-popover');
    const trigger = container?.querySelector<HTMLElement>('.toolbar-picker');
    const parent = popup?.parentElement;
    vi.spyOn(popup!, 'offsetParent', 'get').mockReturnValue(parent ?? null);
    vi.spyOn(boundary!, 'getBoundingClientRect').mockReturnValue({
      ...boundary!.getBoundingClientRect(),
      left: 100,
      right: 350,
    });
    vi.spyOn(parent!, 'getBoundingClientRect').mockReturnValue({
      ...parent!.getBoundingClientRect(),
      left: 300,
      right: 340,
    });
    vi.spyOn(trigger!, 'getBoundingClientRect').mockReturnValue({
      ...trigger!.getBoundingClientRect(),
      left: 300,
      right: 340,
    });
    vi.spyOn(popup!, 'scrollWidth', 'get').mockReturnValue(288);
    window.dispatchEvent(new Event('resize'));
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    expect(popup?.style.width).toBe('250px');
    expect(popup?.style.left).toBe('-200px');
  });

  describe('with many agents', () => {
    const manyAgents = () => [
      createAgent({ name: 'build', mode: 'primary' }),
      createAgent({ name: 'plan', mode: 'primary' }),
      ...['code-reviewer', 'tester', 'security'].map((name) =>
        createAgent({ name: `team/${name}`, mode: 'all', builtIn: false })
      ),
      ...['docs-editor', 'translator', 'copywriter'].map((name) =>
        createAgent({ name: `writers/${name}`, mode: 'all', builtIn: false })
      ),
    ];

    function renderMany(props: { onSelect?: (agent: Agent) => void } = {}) {
      const agents = manyAgents();
      renderAndFlush(() => (
        <AgentPicker
          agents={agents}
          selectedAgent="team/tester"
          selectedLabel="Team/Tester"
          focusIndex={0}
          showPicker={true}
          getLabel={(agent) => formatAgentLabel(agent.name)}
          getDetail={(agent) => agent.description ?? 'No description'}
          onToggle={vi.fn()}
          onSelect={props.onSelect ?? vi.fn()}
          onFocusIndex={vi.fn()}
        />
      ));
      return agents;
    }

    const groupTitles = () =>
      Array.from(
        container?.querySelectorAll('.agent-picker-group-header') ?? [],
        (header) => header.textContent
      );
    const optionLabels = () =>
      Array.from(
        container?.querySelectorAll('.agent-popover .toolbar-popover-item') ?? [],
        (option) => option.querySelector('.agent-picker-option-label')?.textContent
      );
    const search = () => container?.querySelector<HTMLInputElement>('[aria-label="Search agents"]');

    beforeEach(() => {
      setState(storePath('pinnedAgents', []));
      flushSolid();
    });

    afterEach(() => {
      setState(storePath('pinnedAgents', []));
      window.localStorage.removeItem(STORAGE_KEYS.pinnedAgents);
    });

    it.each([
      [2, false],
      [4, false],
      [5, true],
    ])('switches to search at the cutoff with %i agents: %s', (count, searchable) => {
      renderAndFlush(() => (
        <AgentPicker
          agents={manyAgents().slice(0, count)}
          selectedAgent="build"
          selectedLabel="Build"
          focusIndex={0}
          showPicker={true}
          getLabel={(agent) => formatAgentLabel(agent.name)}
          getDetail={() => ''}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
          onFocusIndex={vi.fn()}
        />
      ));

      expect(count >= AGENT_PICKER_SEARCH_MIN_AGENTS).toBe(searchable);
      expect(search() != null).toBe(searchable);
      expect(container?.querySelector('.agent-popover.searchable') != null).toBe(searchable);
      expect(container?.querySelector('.agent-picker-pin') != null).toBe(searchable);
      expect(container?.querySelector('.toolbar-popover-header')?.textContent ?? null).toBe(
        searchable ? null : 'Agent'
      );
      expect(container?.querySelectorAll('.agent-popover .toolbar-popover-item')).toHaveLength(
        count
      );
    });

    it('groups nested agents by folder and focuses the search field', async () => {
      renderMany();
      await flushMicrotasks();
      flushSolid();

      expect(document.activeElement).toBe(search());
      expect(groupTitles()).toEqual(['Agents', 'Team', 'Writers']);
      expect(optionLabels().slice(0, 4)).toEqual(['Build', 'Plan', 'Code Reviewer', 'Tester']);
      expect(
        container?.querySelector('.toolbar-popover-item.keyboard-focus')?.textContent
      ).toContain('Tester');
    });

    it('filters agents and selects the focused match with Enter', () => {
      const onSelect = vi.fn();
      const agents = renderMany({ onSelect });
      const input = search()!;

      input.value = 'writ';
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      expect(groupTitles()).toEqual(['Writers']);

      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      flushSolid();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      flushSolid();
      expect(onSelect).toHaveBeenCalledWith(agents[6]);

      input.value = 'missing';
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      expect(container?.querySelector('.agent-picker-empty')?.textContent).toBe(
        'No matching agents'
      );
    });

    it('marks agents with a configured model by provider and names the model', () => {
      const agents = manyAgents();
      const models = new Map<string, AgentPickerModel>([
        [
          'team/tester',
          { providerID: 'openai', name: 'GPT-4.1', reasoning: 'High', available: true },
        ],
        [
          'team/security',
          {
            providerID: 'custom-provider',
            name: 'retired',
            reasoning: null,
            available: false,
          },
        ],
      ]);
      renderAndFlush(() => (
        <AgentPicker
          agents={agents}
          selectedAgent="team/tester"
          selectedLabel="Team/Tester"
          focusIndex={0}
          showPicker={true}
          getLabel={(agent) => formatAgentLabel(agent.name)}
          getDetail={() => ''}
          getModel={(agent) => models.get(agent.name) ?? null}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
          onFocusIndex={vi.fn()}
        />
      ));

      const markers = container?.querySelectorAll<HTMLElement>('.agent-picker-option-model') ?? [];
      expect(markers).toHaveLength(2);
      expect(markers[0]?.dataset.providerId).toBe('openai');
      expect(markers[0]?.querySelector('.provider-icon')).not.toBeNull();
      expect(markers[0]?.textContent).toBe('GPT-4.1 · High');
      expect(markers[1]?.classList.contains('unavailable')).toBe(true);
      expect(markers[1]?.querySelector('.provider-icon')).toBeNull();
      expect(markers[1]?.querySelector('.agent-picker-option-provider')).not.toBeNull();
      expect(markers[1]?.textContent).toBe('retired (unavailable)');
    });

    it('pins agents above their groups and persists the pin', () => {
      renderMany();

      container
        ?.querySelector<HTMLButtonElement>('[aria-label="Pin Writers/Translator"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      flushSolid();

      expect(state.pinnedAgents).toEqual(['writers/translator']);
      expect(JSON.parse(window.localStorage.getItem(STORAGE_KEYS.pinnedAgents)!)).toEqual([
        'writers/translator',
      ]);
      expect(groupTitles()).toEqual(['Pinned', 'Agents', 'Team', 'Writers']);
      expect(optionLabels()[0]).toBe('TranslatorWriters');

      container
        ?.querySelector<HTMLButtonElement>('[aria-label="Unpin Writers/Translator"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      flushSolid();
      expect(state.pinnedAgents).toEqual([]);
      expect(groupTitles()).toEqual(['Agents', 'Team', 'Writers']);
    });
  });

  it('shows and selects the default reasoning option', async () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    const [showPicker, setShowPicker] = createSignal(false);

    renderAndFlush(() => (
      <VariantPicker
        variants={['low', 'high']}
        selectedVariant="high"
        selectedLabel="High"
        showPicker={showPicker()}
        getLabel={(variant) => variant.toUpperCase()}
        onToggle={onToggle}
        onSelect={onSelect}
      />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker');
    expect(toggleButton?.getAttribute('aria-label')).toBe('Thinking level');
    expect(toggleButton?.classList.contains('maximum-reasoning-selected')).toBe(false);
    expect(container?.querySelector('.toolbar-popover')).toBeNull();

    toggleButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    expect(onToggle).toHaveBeenCalledOnce();

    setShowPicker(true);
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    const options = container?.querySelectorAll<HTMLButtonElement>('.toolbar-popover-item') ?? [];
    expect(options).toHaveLength(3);
    expect(options[0]?.textContent).toContain('Default');
    expect(options[2]?.className).toContain('selected');

    options[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it.each([
    ['max', 'Maximum'],
    ['Ultra', 'Ultra'],
    ['xhigh', 'Extra-high'],
    ['Xhigh', 'Extra-high'],
  ])('warns when %s reasoning is selected', async (variant, level) => {
    vi.useFakeTimers();
    renderAndFlush(() => (
      <VariantPicker
        variants={['low', variant]}
        selectedVariant={variant}
        selectedLabel={variant}
        showPicker={false}
        getLabel={(value) => value.toUpperCase()}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker');

    expect(toggleButton?.classList.contains('maximum-reasoning-selected')).toBe(true);

    toggleButton?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    await vi.advanceTimersByTimeAsync(1500);
    flushSolid();

    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      `${level} reasoning may be more expensive and can sometimes produce worse results.`
    );
    expect(document.querySelector('[role="tooltip"] [role="separator"]')).toBeNull();
  });

  it('warns about the duration and usage of Persistent reasoning', async () => {
    vi.useFakeTimers();
    renderAndFlush(() => (
      <VariantPicker
        variants={['max', 'persistent']}
        selectedVariant="persistent"
        selectedLabel="Persistent"
        showPicker={false}
        getLabel={(value) => value}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    const toggleButton = container?.querySelector<HTMLButtonElement>('.toolbar-picker');
    expect(toggleButton?.classList.contains('maximum-reasoning-selected')).toBe(true);

    toggleButton?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    await vi.advanceTimersByTimeAsync(1500);
    flushSolid();

    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Persistent reasoning can keep working for up to 24 hours per task and may use a large share of usage limits.'
    );
  });

  it.each(['high', 'xhigh'])(
    'explains why active-turn %s reasoning requires queueing',
    async (variant) => {
      vi.useFakeTimers();
      renderAndFlush(() => (
        <VariantPicker
          variants={['high', 'xhigh']}
          selectedVariant={variant}
          selectedLabel={variant}
          showPicker={false}
          queueOnly={true}
          getLabel={(value) => value}
          onToggle={vi.fn()}
          onSelect={vi.fn()}
        />
      ));
      const button = container?.querySelector<HTMLButtonElement>('.toolbar-picker');
      expect(button?.disabled).toBe(false);
      button?.dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();
      await vi.advanceTimersByTimeAsync(1500);
      flushSolid();
      const text = document.querySelector('[role="tooltip"]')?.textContent;
      expect(text).toContain(QUEUE_ONLY_SELECTION_TOOLTIP);
      const separator = document.querySelector('[role="tooltip"] [role="separator"]');
      expect(separator).not.toBeNull();
      expect(separator?.nextElementSibling?.textContent).toBe(QUEUE_ONLY_SELECTION_TOOLTIP);
      if (variant === 'xhigh') expect(text).toContain('can sometimes produce worse results.');
    }
  );

  it('right-aligns the variant picker popover when a boundary is provided', async () => {
    const boundary = document.createElement('div');
    document.body.appendChild(boundary);
    const [showPicker, setShowPicker] = createSignal(false);

    renderAndFlush(() => (
      <VariantPicker
        boundaryRef={boundary}
        alignTo="right"
        variants={['low', 'high']}
        selectedVariant="high"
        selectedLabel="High"
        showPicker={showPicker()}
        getLabel={(variant) => variant.toUpperCase()}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
      />
    ));

    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    const wrapper = container?.querySelector('.toolbar-picker')
      ?.parentElement as HTMLDivElement | null;

    vi.spyOn(boundary, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 200, 24));
    vi.spyOn(wrapper!, 'getBoundingClientRect').mockReturnValue(rect(140, 0, 60, 24));

    setShowPicker(true);
    flushSolid();
    await flushMicrotasks();
    flushSolid();

    const popover = container?.querySelector<HTMLElement>('.toolbar-popover');

    expect(popover?.style.left).toBe('auto');
    expect(popover?.style.right).toBe('0px');

    boundary.remove();
    flushSolid();
  });

  it('renders the model picker fallback when no model is selected', () => {
    const onToggle = vi.fn();

    renderAndFlush(() => (
      <ModelPickerButton
        providerID={null}
        providerName="OpenAI"
        modelName=""
        canEllipsize={false}
        onToggle={onToggle}
      />
    ));

    const button = container?.querySelector<HTMLButtonElement>('.model-picker-btn');

    expect(button?.getAttribute('aria-label')).toBe('Choose model');
    expect(button?.getAttribute('title')).toBeNull();
    expect(button?.className).not.toContain('model-ellipsis');
    expect(button?.textContent).toContain('Model');
    expect(container?.querySelector('.provider-icon')).toBeNull();

    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('renders the model picker icon and full title when a model is selected', () => {
    renderAndFlush(() => (
      <ModelPickerButton
        providerID="openai"
        modelID="gpt-4.1"
        providerName="OpenAI"
        modelName="gpt-4.1"
        canEllipsize={true}
        onToggle={vi.fn()}
      />
    ));

    const button = container?.querySelector<HTMLButtonElement>('.model-picker-btn');
    const providerIcon = container?.querySelector<HTMLElement>('.provider-icon');
    const modelName = container?.querySelector('.model-name-text');

    expect(button?.getAttribute('aria-label')).toBe('OpenAI / gpt-4.1');
    expect(button?.dataset.providerId).toBe('openai');
    expect(button?.dataset.modelId).toBe('gpt-4.1');
    expect(button?.className).toContain('model-ellipsis');
    expect(button?.className).not.toContain('fast-model-selected');
    expect(modelName?.textContent).toBe('gpt-4.1');
    expect(providerIcon).toBeInstanceOf(HTMLElement);
    expect(providerIcon?.style.getPropertyValue('--provider-icon-mask')).toContain('url(');
  });

  it.each([
    ['anthropic', 'Anthropic', 'Claude Opus 5 Fast', 'Claude Opus 5 '],
    ['openai', 'OpenAI', 'GPT-6.1 Sol Fast', 'GPT-6.1 Sol '],
  ])(
    'renders %s Fast models with regular styling and the cost tooltip',
    async (providerID, providerName, modelName, formattedName) => {
      vi.useFakeTimers();
      renderAndFlush(() => (
        <ModelPickerButton
          providerID={providerID}
          providerName={providerName}
          modelName={modelName}
          canEllipsize={false}
          onToggle={vi.fn()}
        />
      ));

      const button = container?.querySelector<HTMLButtonElement>('.model-picker-btn');
      expect(button?.getAttribute('aria-label')).toBe(`${providerName} / ${modelName}`);
      expect(button?.className).not.toContain('fast-model-selected');
      expect(container?.querySelector('.model-name-text')?.textContent).toBe(formattedName);
      expect(container?.querySelector('.model-speed-label')).toBeNull();
      expect(
        container
          ?.querySelector<HTMLElement>('.model-speed-icon')
          ?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(flashSolidIcon));
      expect(container?.querySelectorAll('.model-speed-icon')).toHaveLength(1);
      expect(container?.querySelector('.model-speed-icons-ultrafast')).toBeNull();

      button?.dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();
      await vi.advanceTimersByTimeAsync(1_500);
      flushSolid();

      const tooltip = document.querySelector('[role="tooltip"]');
      expect(tooltip?.querySelector('.model-picker-tooltip > span')?.textContent).toBe(
        `${providerName} / ${modelName}`
      );
      expect(tooltip?.querySelector('.model-picker-tooltip-detail')?.textContent).toBe(
        'Fast mode may consume usage limits faster and cost more.'
      );
    }
  );

  it.each(['GPT-6 Astra Ultrafast', 'Claude Opus 5 Ultrafast'])(
    'renders %s with two clustered flash icons and the original fast warning styling',
    async (modelName) => {
      vi.useFakeTimers();
      renderAndFlush(() => (
        <ModelPickerButton
          providerID="openai"
          providerName="OpenAI"
          modelName={modelName}
          canEllipsize={false}
          onToggle={vi.fn()}
        />
      ));
      const button = container?.querySelector<HTMLButtonElement>('.model-picker-btn');
      expect(button?.classList.contains('ultrafast-model-selected')).toBe(true);
      expect(button?.classList.contains('fast-model-selected')).toBe(false);
      expect(button?.getAttribute('aria-label')).toBe(`OpenAI / ${modelName}`);
      expect(container?.querySelector('.model-name-text')?.textContent).toBe(
        modelName.replace('Ultrafast', '')
      );
      flushSolid();
      expect(container?.querySelectorAll('.model-speed-icon')).toHaveLength(2);
      expect(
        container
          ?.querySelector('.model-speed-icons')
          ?.classList.contains('model-speed-icons-ultrafast')
      ).toBe(true);
      expect(container?.querySelector('.model-speed-label')).toBeNull();
      expect(
        container
          ?.querySelector<HTMLElement>('.model-speed-icon')
          ?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(flashSolidIcon));
      button?.dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();
      await vi.advanceTimersByTimeAsync(1500);
      flushSolid();
      expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(
        'Fast mode may consume usage limits faster and cost more.'
      );
    }
  );

  it('groups two clustered ultrafast flash icons under one cost tooltip in model lists', async () => {
    vi.useFakeTimers();
    renderAndFlush(() => <FormattedModelName name="GPT-6 Astra Ultrafast" />);
    const symbols = container?.querySelectorAll(
      '[aria-label="Fast mode may consume usage limits faster and cost more."]'
    );
    expect(symbols).toHaveLength(1);
    expect(symbols?.[0]?.classList.contains('model-speed-icons')).toBe(true);
    expect(symbols?.[0]?.classList.contains('model-speed-icons-ultrafast')).toBe(true);
    expect(symbols?.[0]?.querySelectorAll('.model-speed-icon')).toHaveLength(2);
    expect(
      container
        ?.querySelector<HTMLElement>('.model-speed-icon')
        ?.style.getPropertyValue('--ui-icon-mask')
    ).toBe(toCssUrl(flashSolidIcon));
    symbols?.[0]?.dispatchEvent(new MouseEvent('mouseenter'));
    flushSolid();
    await vi.advanceTimersByTimeAsync(300);
    flushSolid();
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
      'Fast mode may consume usage limits faster and cost more.'
    );
  });

  it.each([
    [10, 30, 0, 0, true],
    [15, 75, 0, 0, true],
    [9.99, 30, 100, 100, false],
    [10, 29.99, 100, 100, false],
    [0, 0, 100, 100, false],
    [NaN, 30, 100, 100, false],
    [10, Infinity, 100, 100, false],
  ])(
    'uses non-fast pricing %s/%s instead of fast pricing %s/%s for red styling',
    (input, output, fastInput, fastOutput, warning) => {
      const providers: Provider[] = [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-6.1-sol': {
              id: 'gpt-6.1-sol',
              name: 'GPT-6.1 Sol',
              capabilities: { toolcall: true },
              cost: { input, output },
            },
            'gpt-6.1-sol-fast': {
              id: 'gpt-6.1-sol-fast',
              name: 'GPT-6.1 Sol Fast',
              capabilities: { toolcall: true },
              cost: { input: fastInput, output: fastOutput },
            },
          },
        },
      ];
      renderAndFlush(() => (
        <ModelPickerButton
          providerID="openai"
          modelID="gpt-6.1-sol-fast"
          providerName="OpenAI"
          modelName="GPT-6.1 Sol Fast"
          providers={providers}
          canEllipsize={false}
          onToggle={vi.fn()}
        />
      ));
      expect(
        container?.querySelector('.model-picker-btn')?.classList.contains('fast-model-selected')
      ).toBe(warning);
    }
  );

  it.each([
    { label: 'Astra catalog pricing', pricing: { input: 10, output: 50 }, warning: true },
    { label: 'inexpensive catalog pricing', pricing: { input: 5, output: 25 }, warning: false },
    { label: 'missing catalog pricing', pricing: null, warning: false },
    { label: 'incomplete catalog pricing', pricing: { input: 10 }, warning: false },
  ])('uses $label when subscription provider rates are zero', async ({ pricing, warning }) => {
    vi.mocked(client.config.modelPricing).mockResolvedValue(pricing);
    renderAndFlush(() => (
      <ModelPickerButton
        providerID="openai"
        providerName="OpenAI"
        modelID="gpt-6-astra-fast"
        modelName="GPT-6 Astra Fast"
        providers={[
          {
            id: 'openai',
            name: 'OpenAI',
            source: 'api',
            models: {
              'gpt-6-astra': {
                id: 'gpt-6-astra',
                name: 'GPT-6 Astra',
                capabilities: { toolcall: true },
                cost: { input: 0, output: 0 },
              },
              'gpt-6-astra-fast': {
                id: 'gpt-6-astra-fast',
                name: 'GPT-6 Astra Fast',
                capabilities: { toolcall: true },
                cost: { input: 100, output: 100 },
              },
            },
          },
        ]}
        canEllipsize={false}
        onToggle={vi.fn()}
      />
    ));
    expect(container?.querySelector('.fast-model-selected')).toBeNull();
    await flushMicrotasks();
    flushSolid();
    expect(client.config.modelPricing).toHaveBeenCalledExactlyOnceWith('openai', 'gpt-6-astra');
    expect(
      container?.querySelector('.model-picker-btn')?.classList.contains('fast-model-selected')
    ).toBe(warning);
  });

  it('ignores late expensive pricing after switching to a cheaper fast model', async () => {
    let resolveAstra: ((pricing: ModelPricing | null) => void) | undefined;
    vi.mocked(client.config.modelPricing).mockImplementation((_providerID, modelID) =>
      modelID === 'astra'
        ? new Promise((resolve) => {
            resolveAstra = resolve;
          })
        : Promise.resolve({ input: 5, output: 25 })
    );
    const [model, setModel] = createSignal('Astra');
    renderAndFlush(() => (
      <ModelPickerButton
        providerID="openai"
        providerName="OpenAI"
        modelID={`${model().toLowerCase()}-fast`}
        modelName={`GPT-6 ${model()} Fast`}
        providers={[
          {
            id: 'openai',
            name: 'OpenAI',
            source: 'api',
            models: {
              astra: {
                id: 'astra',
                name: 'GPT-6 Astra',
                capabilities: { toolcall: true },
                cost: { input: 0, output: 0 },
              },
              sol: {
                id: 'sol',
                name: 'GPT-6 Sol',
                capabilities: { toolcall: true },
                cost: { input: 0, output: 0 },
              },
            },
          },
        ]}
        canEllipsize={false}
        onToggle={vi.fn()}
      />
    ));
    setModel('Sol');
    flushSolid();
    await flushMicrotasks();
    flushSolid();
    expect(resolveAstra).toBeDefined();
    resolveAstra?.({ input: 10, output: 50 });
    flushSolid();
    await flushMicrotasks();
    flushSolid();
    expect(container?.querySelector('.fast-model-selected')).toBeNull();
  });

  it('matches non-fast pricing by name and updates when pricing becomes available', () => {
    const [providers, setProviders] = createSignal<Provider[]>([
      {
        id: 'anthropic',
        name: 'Anthropic',
        source: 'api',
        models: {
          'opus-priority': {
            id: 'opus-priority',
            name: 'Claude Opus 5 Fast',
            capabilities: { toolcall: true },
            cost: { input: 100, output: 100 },
          },
        },
      },
    ]);
    renderAndFlush(() => (
      <ModelPickerButton
        providerID="anthropic"
        modelID="opus-priority"
        providerName="Anthropic"
        modelName="Claude Opus 5 Fast"
        providers={providers()}
        canEllipsize={false}
        onToggle={vi.fn()}
      />
    ));
    const button = () => container?.querySelector('.model-picker-btn');
    expect(button()?.classList.contains('fast-model-selected')).toBe(false);
    setProviders([
      {
        ...providers()[0]!,
        models: {
          ...providers()[0]!.models,
          opus: {
            id: 'opus',
            name: 'Claude Opus 5',
            capabilities: { toolcall: true },
            cost: { input: 10, output: 30 },
          },
        },
      },
    ]);
    flushSolid();
    expect(button()?.classList.contains('fast-model-selected')).toBe(true);
    setProviders([]);
    flushSolid();
    expect(button()?.classList.contains('fast-model-selected')).toBe(false);
  });

  it('does not color an expensive non-fast model red', () => {
    renderAndFlush(() => (
      <ModelPickerButton
        providerID="openai"
        modelID="gpt-6.1-sol"
        providerName="OpenAI"
        modelName="GPT-6.1 Sol"
        providers={[
          {
            id: 'openai',
            name: 'OpenAI',
            source: 'api',
            models: {
              'gpt-6.1-sol': {
                id: 'gpt-6.1-sol',
                name: 'GPT-6.1 Sol',
                capabilities: { toolcall: true },
                cost: { input: 10, output: 30 },
              },
            },
          },
        ]}
        canEllipsize={false}
        onToggle={vi.fn()}
      />
    ));
    expect(container?.querySelector('.fast-model-selected')).toBeNull();
  });

  it.each(['GPT-6.1 Sol', 'GPT-6.1 Sol Fast'])(
    'explains why active-turn %s model selection requires queueing',
    async (modelName) => {
      vi.useFakeTimers();
      renderAndFlush(() => (
        <ModelPickerButton
          providerID="openai"
          providerName="OpenAI"
          modelName={modelName}
          canEllipsize={false}
          queueOnly={true}
          onToggle={vi.fn()}
        />
      ));
      const button = container?.querySelector<HTMLButtonElement>('.model-picker-btn');
      expect(button?.disabled).toBe(false);
      button?.dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();
      await vi.advanceTimersByTimeAsync(1500);
      flushSolid();
      const text = document.querySelector('[role="tooltip"]')?.textContent;
      expect(text).toContain(`OpenAI / ${modelName}`);
      expect(text).toContain(QUEUE_ONLY_SELECTION_TOOLTIP);
      const separator = document.querySelector('[role="tooltip"] [role="separator"]');
      expect(separator).not.toBeNull();
      expect(separator?.nextElementSibling?.textContent).toBe(QUEUE_ONLY_SELECTION_TOOLTIP);
      if (modelName.endsWith('Fast'))
        expect(text).toContain('Fast mode may consume usage limits faster and cost more.');
    }
  );

  it('omits the provider limit chip when no label is available', () => {
    renderAndFlush(() => <ProviderLimitChip badges={[]} title={null} onClick={vi.fn()} />);

    expect(container?.querySelector('button')).toBeNull();
  });

  it('renders the provider limit chip interactions and cycle guard paths', () => {
    const onClick = vi.fn();

    renderAndFlush(() => (
      <div>
        <ProviderLimitChip
          badges={[
            { label: '0%', tone: 'error' },
            { label: '12%', tone: 'warning' },
          ]}
          title="Daily requests remaining"
          onClick={onClick}
        />
        <ProviderLimitChip
          badges={[{ label: '40%', tone: 'default' }]}
          title={null}
          ariaLabel={null}
          onClick={vi.fn()}
        />
      </div>
    ));

    const buttons = container?.querySelectorAll<HTMLButtonElement>('.toolbar-limit-chip') ?? [];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Daily requests remaining');
    expect(buttons[0]?.textContent).toContain('Limits:');
    expect(buttons[0]?.textContent).toContain('0%');
    expect(buttons[0]?.textContent).toContain('12%');
    expect(buttons[0]?.textContent).toContain('·');
    expect(buttons[1]?.getAttribute('aria-label')).toBe('Provider limits');
    expect(buttons[1]?.textContent).toContain('40%');
    expect(buttons[0]?.querySelector('.toolbar-limit-chip-badge.error')).toBeInstanceOf(
      HTMLElement
    );
    expect(buttons[0]?.querySelector('.toolbar-limit-chip-badge.warning')).toBeInstanceOf(
      HTMLElement
    );

    buttons[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(onClick).toHaveBeenCalledOnce();
  });

  it('handles provider limit clicks before bubbling can be interrupted', () => {
    const onClick = vi.fn();

    renderAndFlush(() => (
      <div ref={(element) => element.addEventListener('click', (event) => event.stopPropagation())}>
        <ProviderLimitChip
          badges={[{ label: '40%', tone: 'default' }]}
          title="Daily requests remaining"
          onClick={onClick}
        />
      </div>
    ));

    container
      ?.querySelector<HTMLButtonElement>('.toolbar-limit-chip')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();

    expect(onClick).toHaveBeenCalledOnce();
  });
});
