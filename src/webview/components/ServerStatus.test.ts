import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type { ServerErrorDetail, ServerStatus as Status } from '../../shared/protocol';
import { resetDefaultAppState, setState } from '../lib/state';
import { ServerStatus } from './ServerStatus';

const post = vi.hoisted(() => vi.fn());
/* oxlint-disable anti-slop/no-module-mocking -- Capture setup and recovery requests without starting an extension host. */
vi.mock('../lib/bridge', () => ({ postMessage: post, onMessage: vi.fn() }));

let container: HTMLDivElement;
let cleanup: () => void;

function display(status: Status) {
  setState(storePath('serverStatus', status));
  cleanup = render(() => ServerStatus(), container);
  flushSolid();
}

function failure(message: string, detail?: ServerErrorDetail) {
  display({ state: 'error', message, detail });
}

function click(label: string) {
  const button = [...container.querySelectorAll('button')].find((item) =>
    item.textContent?.trim().startsWith(label)
  );
  if (!button) throw new Error(`Missing ${label}: ${container.textContent}`);
  button.click();
  flushSolid();
}

describe('ServerStatus', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class implements ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    resetDefaultAppState();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup?.();
    flushSolid();
    Reflect.deleteProperty(window, '__initialWebviewState');
    container.remove();
    resetDefaultAppState();
    flushSolid();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps a brief connection quiet, then offers elapsed time and the log', () => {
    vi.useFakeTimers();
    display({ state: 'starting' });
    expect(container.textContent).toContain('Connecting to OpenCode...');
    expect(container.querySelectorAll('.loading-dot')).toHaveLength(3);
    expect(container.querySelector('button')).toBeNull();
    vi.advanceTimersByTime(6000);
    flushSolid();
    expect(container.textContent).toContain('6 seconds');
    click('Show connection log');
    expect(post).toHaveBeenCalledWith({ type: 'vscode/show-output' });
    setState(storePath('serverStatus', { state: 'starting', waitingForWindow: true }));
    flushSolid();
    expect(container.textContent).toContain('Check the other window for a prompt');
    expect(container.textContent).not.toContain('Connecting to OpenCode');
  });

  it('shows only detection progress before a startup decision', () => {
    setState(storePath('emptyStateLogoUri', 'https://example.test/varro.png'));
    display({ state: 'stopped' });
    expect(
      container.querySelector('[aria-label="Detecting OpenCode server"] img')?.classList
    ).toContain('animate-pulse-soft');
    expect(container.textContent).toContain('Looking for OpenCode');
    expect(container.querySelectorAll('.loading-dot')).toHaveLength(3);
    expect(container.querySelector('button')).toBeNull();
  });

  it.each(['server-crashed', 'server-not-starting', 'server-unresponsive'] as const)(
    'explains %s and offers restart only after retries stop',
    (kind) => {
      const message = 'OpenCode server stopped unexpectedly (code 70): fatal: disk is full.';
      failure(message, { kind, retrying: true });
      expect(container.querySelector('.server-status-heading')?.textContent).toContain(
        'Free some space'
      );
      expect(container.querySelector('details pre')?.textContent).toBe(message);
      expect(container.querySelector('[role=status]')?.textContent).toContain(
        kind === 'server-unresponsive' ? 'reconnect automatically' : 'restart automatically'
      );
      expect(container.textContent).not.toContain('Restart OpenCode');
      setState(
        storePath('serverStatus', { state: 'error', message, detail: { kind, retrying: false } })
      );
      flushSolid();
      click('Restart OpenCode');
      expect(post).toHaveBeenCalledWith({ type: 'server/restart' });
    }
  );

  it('preserves unknown connection diagnostics and general settings', () => {
    failure('  Could not connect. The server did not respond.  ');
    expect(container.querySelector('.whitespace-pre-line')?.textContent).toBe(
      'Could not connect.\nThe server did not respond.'
    );
    click('Open Settings');
    expect(post).toHaveBeenCalledWith({
      type: 'vscode/open-settings',
      payload: { query: 'varro.server' },
    });
  });

  it('offers the port setting and preserves the exact bind error', () => {
    failure('Failed to bind local server port');
    expect(container.querySelector('details pre')?.textContent).toBe(
      'Failed to bind local server port'
    );
    click('Open port setting');
    expect(post).toHaveBeenCalledWith({
      type: 'vscode/open-settings',
      payload: { query: 'varro.server.port' },
    });
    click('Retry startup');
    expect(post).toHaveBeenLastCalledWith({ type: 'server/restart' });
  });

  it('lets legacy hosts preview and copy the command before running it', async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    failure('OpenCode CLI not found on PATH');
    expect(container.textContent).toContain('Ask about your code');
    expect(container.textContent).not.toContain('npm');
    click('Set up OpenCode');
    container.querySelector<HTMLButtonElement>('[aria-label^="Copy command:"]')?.click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('npm i -g --allow-scripts=@opencode/cli @opencode/cli');
    expect(container.textContent).toContain(
      '--allow-scripts lets only OpenCode run its setup step'
    );
    expect(post).not.toHaveBeenCalled();
    click('Other ways to install');
    expect(post).toHaveBeenCalledWith({
      type: 'vscode/open-external',
      payload: { url: 'https://opencode.ai/v2/docs/' },
    });
  });

  it('checks the WSL host without rerunning the install, and stops when leaving', () => {
    vi.useFakeTimers();
    failure('Missing', {
      kind: 'cli-missing',
      installHost: {
        platform: 'linux',
        arch: 'x64',
        remote: 'wsl',
        distribution: 'Ubuntu',
        hasNpm: true,
        attachOnly: false,
      },
    });
    click('Set up OpenCode');
    expect(container.textContent).toContain('WSL · Ubuntu');
    click('Run install in terminal');
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: 'terminal/run',
      payload: {
        command: 'npm i -g --allow-scripts=@opencode/cli @opencode/cli',
        title: 'OpenCode Install',
      },
    });
    vi.advanceTimersByTime(3000);
    expect(post).toHaveBeenLastCalledWith({ type: 'server/setup', payload: { action: 'detect' } });
    click('Show terminal');
    expect(post).toHaveBeenLastCalledWith({
      type: 'server/setup',
      payload: { action: 'show-terminal' },
    });
    click('Back');
    vi.advanceTimersByTime(6000);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('ends automatic detection after two minutes, keeping manual checks available', () => {
    vi.useFakeTimers();
    failure('Missing', { kind: 'cli-missing' });
    click('Set up OpenCode');
    click('Run install in terminal');
    vi.advanceTimersByTime(120_000);
    flushSolid();
    expect(container.textContent).toContain('Automatic checks have stopped');
    post.mockClear();
    vi.advanceTimersByTime(30_000);
    expect(post).not.toHaveBeenCalled();
    click('Check again');
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: 'server/setup',
      payload: { action: 'check' },
    });
  });

  it.each(['x64', 'arm64'])(
    'offers the matching Windows %s ZIP and a native picker, never npm',
    (arch) => {
      failure('Missing', {
        kind: 'cli-missing',
        installHost: { platform: 'win32', arch, hasNpm: true, attachOnly: false },
      });
      click('Set up OpenCode');
      expect(container.textContent).not.toContain('npm');
      click('Download OpenCode');
      expect(post).toHaveBeenCalledWith({
        type: 'vscode/open-external',
        payload: {
          url: `https://opencode.ai/update/api/latest/cli/opencode/opencode-windows-${arch}.zip`,
        },
      });
      click('Choose opencode.exe');
      expect(post).toHaveBeenLastCalledWith({
        type: 'server/setup',
        payload: { action: 'choose' },
      });
    }
  );

  it.each([
    ['linux', 'I already have OpenCode', 'Varro will use it in this window'],
    ['win32', 'Set up OpenCode', 'below to use it in this window'],
  ])('says a %s remote file applies to this window, not saved Settings', (platform, step, text) => {
    failure('Missing', {
      kind: 'cli-missing',
      installHost: {
        platform,
        arch: 'x64',
        remote: 'ssh-remote',
        hasNpm: false,
        attachOnly: false,
      },
    });
    click(step);
    expect(container.textContent).toContain(text);
    expect(container.textContent).not.toContain('save its location in Settings');
  });

  it('uses the official script without npm', () => {
    failure('Missing', {
      kind: 'cli-missing',
      installHost: { platform: 'darwin', arch: 'arm64', hasNpm: false, attachOnly: false },
    });
    click('Set up OpenCode');
    expect(container.textContent).toContain('macOS');
    expect(container.querySelector('pre')?.textContent).toBe(
      'curl -fsSL https://opencode.ai/v2/install | bash'
    );
  });

  it('keeps local installation out of attach-only mode', () => {
    failure('Missing', {
      kind: 'cli-missing',
      installHost: { platform: 'linux', arch: 'x64', hasNpm: true, attachOnly: true },
    });
    expect(container.textContent).toContain('server host');
    expect(container.textContent).not.toContain('Set up OpenCode');
    expect(container.textContent).not.toContain('Choose OpenCode');
  });

  it('shows search locations and checks an existing install without running a command', () => {
    failure('Missing', { kind: 'cli-missing', searchedPaths: ['/usr/bin', '/opt/bin'] });
    click('I already have OpenCode');
    expect(container.textContent).toContain('Varro will save its location in Settings.');
    expect(container.querySelector('details pre')?.textContent).toBe('/usr/bin\n/opt/bin');
    click('Check again');
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: 'server/setup',
      payload: { action: 'check' },
    });
  });

  it('lets users copy, replace or clear the saved path without offering installation', async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const configuredCommand = '/a/very/long/path/that/must/remain/readable/opencode';
    failure('Missing file', { kind: 'cli-path-invalid', configuredCommand });
    expect(container.querySelector('.server-status-command-text')?.textContent).toBe(
      configuredCommand
    );
    expect(container.textContent).not.toContain('npm');
    container.querySelector<HTMLButtonElement>('[aria-label^="Copy path:"]')?.click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith(configuredCommand);
    click('Choose OpenCode file');
    click('Use automatic detection');
    expect(post.mock.calls).toEqual([
      [{ type: 'server/setup', payload: { action: 'choose' } }],
      [{ type: 'server/setup', payload: { action: 'automatic' } }],
    ]);
  });

  it('groups versions and the upgrade command when the installed version is known', () => {
    failure('OpenCode update required.', {
      kind: 'update-required',
      observed: 'the installed CLI is 2.0.5',
      required: '2.0.6',
      suggestedCommand: 'opencode upgrade',
    });
    const info = container.querySelector('.service-update-info');
    expect(info?.textContent).toContain('Installed2.0.5');
    expect(info?.textContent).toContain('Required2.0.6 or newer');
    expect(info?.querySelector('pre')?.textContent).toBe('opencode upgrade');
  });

  it('offers the update log first when the installer times out', () => {
    failure('Installer timed out', { kind: 'update-failed', cause: 'timeout' });
    expect(container.querySelector('button')?.textContent).toBe('Show update log');
    click('Show update log');
    expect(post).toHaveBeenCalledWith({ type: 'vscode/show-output' });
  });

  it('retains the legacy upgrade command before any failure', () => {
    failure(
      'OpenCode update required. Varro requires OpenCode 1.17.0 or newer, but the running server is 1.15.13.'
    );
    expect(container.querySelector('.server-status-heading')?.textContent).toContain(
      'Varro requires OpenCode 1.17.0 or newer.'
    );
    expect(container.querySelector('.server-status-command-text')?.textContent).toBe(
      'opencode upgrade'
    );
  });

  it('explains the Windows lock and offers only the install-specific recovery', () => {
    const command = 'npm install -g opencode-ai@latest';
    failure('The automatic update failed.', {
      kind: 'update-failed',
      cause: 'windows-file-locked',
      installMethod: 'npm',
      suggestedCommand: command,
    });
    expect(container.querySelector('.server-status-heading')?.textContent).toContain(
      'Windows could not replace opencode.exe'
    );
    expect(container.textContent).toContain('Close the update terminal');
    click('Run update in terminal');
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: 'terminal/run',
      payload: { command, title: 'OpenCode Update' },
    });
  });

  it('keeps manual setup and update commands without terminal actions the host cannot perform', () => {
    Object.assign(window, { __initialWebviewState: { hostCapabilities: { terminals: false } } });
    failure('Missing', { kind: 'cli-missing' });
    click('Set up OpenCode');
    expect(container.textContent).toContain('Run this command in a terminal');
    expect(container.querySelector('.server-status-command-text')?.textContent).toContain(
      '@opencode/cli'
    );
    expect(container.textContent).not.toContain('Run install in terminal');
    click('Check again');
    expect(post).toHaveBeenCalledExactlyOnceWith({
      type: 'server/setup',
      payload: { action: 'check' },
    });

    cleanup();
    failure('The automatic update failed.', {
      kind: 'update-failed',
      cause: 'windows-file-locked',
      suggestedCommand: 'npm install -g opencode-ai@latest',
    });
    expect(container.querySelector('.server-status-command-text')?.textContent).toBe(
      'npm install -g opencode-ai@latest'
    );
    expect(container.textContent).not.toContain('Run update in terminal');
    expect(container.textContent).toContain(
      'When the manual update finishes, select Restart OpenCode.'
    );
    expect(container.textContent).not.toContain('Close the update terminal');
  });

  it.each(['active-sessions', 'foreign-owner', 'verify-failed', 'auto-start-disabled'] as const)(
    'does not offer local commands when blocked by %s',
    (blockedBy) => {
      failure('Update blocked', {
        kind: 'update-blocked',
        blockedBy,
        suggestedCommand: 'opencode upgrade',
      });
      expect(container.textContent).not.toContain('Run update');
      if (blockedBy === 'active-sessions') {
        expect(container.textContent).not.toContain('Restart');
        click('Check again');
      } else click('Restart OpenCode');
      expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'server/restart' });
    }
  );

  it('offers a one-time manual update separately from preferences', () => {
    failure('Update required', {
      kind: 'update-blocked',
      blockedBy: 'auto-update-disabled',
      required: '1.17.0',
      settingId: 'varro.server.autoUpdate',
      installMethod: 'brew',
      suggestedCommand: 'brew upgrade opencode',
    });
    expect(container.textContent).toContain('keep automatic updates off');
    expect(container.textContent).toContain('Homebrew');
    click('Open Settings');
    expect(post).toHaveBeenCalledWith({
      type: 'vscode/open-settings',
      payload: { query: 'varro.server.autoUpdate' },
    });
    click('Run update in terminal');
    expect(post).toHaveBeenLastCalledWith({
      type: 'terminal/run',
      payload: { command: 'brew upgrade opencode', title: 'OpenCode Update' },
    });
  });
});
