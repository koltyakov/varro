/* oxlint-disable anti-slop/no-module-mocking -- The service is driven through VS Code's Git extension and message APIs, which exist only inside the editor. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CancellationToken, Progress, ProgressOptions } from 'vscode';
import type { ChatModelSelection } from '../shared/protocol';
import { ConnectionDeclinedError } from './server-crash';
import { WalkthroughService } from './walkthrough-service';

type TextReport = { content: string; title: string };

const mocks = vi.hoisted(() => ({
  getExtension: vi.fn(),
  showErrorMessage: vi.fn((_message: string): Promise<string | undefined> =>
    Promise.resolve(undefined)
  ),
  showInformationMessage: vi.fn((_message: string): Promise<string | undefined> =>
    Promise.resolve(undefined)
  ),
  withProgress: vi.fn(
    (
      _options: ProgressOptions,
      task: (progress: Progress<never>, token: CancellationToken) => Promise<TextReport>
    ) =>
      task(
        { report: vi.fn() },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) }
      )
  ),
}));

vi.mock('vscode', () => ({
  extensions: { getExtension: mocks.getExtension },
  window: {
    activeTextEditor: undefined,
    showErrorMessage: mocks.showErrorMessage,
    showInformationMessage: mocks.showInformationMessage,
    withProgress: mocks.withProgress,
  },
  ProgressLocation: { Notification: 15 },
  commands: { executeCommand: vi.fn() },
}));
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const PATCH = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1 +1 @@
-old
+new
`;
const model: ChatModelSelection = { providerID: 'openai', modelID: 'review' };

function setup(start: () => Promise<void>) {
  const ensureServerStarted = vi.fn(start);
  const request = vi.fn(async () => ({ providers: [] }));
  const service = new WalkthroughService(
    // Version 1 has no walkthroughs, so a started attempt ends right after the server starts.
    { request, apiVersion: 1 },
    ensureServerStarted,
    () => undefined,
    () => model,
    () => '',
    vi.fn()
  );
  return { service, ensureServerStarted, request };
}

describe('changes walkthrough', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const repository = {
      rootUri: { fsPath: '/repo' },
      state: { workingTreeChanges: [] },
      status: async () => {},
      diff: async (staged: boolean) => (staged ? '' : PATCH),
    };
    const api = { repositories: [repository], getRepository: () => repository };
    mocks.getExtension.mockReturnValue({ isActive: true, exports: { getAPI: () => api } });
  });

  it('ends after one refused connection when a model is selected', async () => {
    const { service, ensureServerStarted, request } = setup(() =>
      Promise.reject(new ConnectionDeclinedError())
    );
    await service.run();
    expect(ensureServerStarted).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
    expect(mocks.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('left untouched')
    );
  });

  it('continues without a context limit when reading it fails for another reason', async () => {
    const { service, ensureServerStarted, request } = setup(async () => {});
    request.mockRejectedValue(new Error('providers unavailable'));
    await service.run();
    expect(ensureServerStarted).toHaveBeenCalledTimes(2);
    expect(mocks.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('require OpenCode v2')
    );
  });

  it('can run again while an earlier error is still shown, but not twice at once', async () => {
    let finishStart = () => {};
    const { service, ensureServerStarted } = setup(() =>
      Promise.reject(new ConnectionDeclinedError())
    );
    let closeError = () => {};
    mocks.showErrorMessage.mockReturnValueOnce(
      new Promise((resolve) => (closeError = () => resolve(undefined)))
    );
    const first = service.run();
    await vi.waitFor(() => expect(mocks.showErrorMessage).toHaveBeenCalledOnce());

    ensureServerStarted.mockReturnValueOnce(new Promise((resolve) => (finishStart = resolve)));
    const second = service.run();
    await vi.waitFor(() => expect(ensureServerStarted).toHaveBeenCalledTimes(2));
    expect(mocks.showInformationMessage).not.toHaveBeenCalled();

    // Closing the old error must not let a third run overlap the second.
    closeError();
    await first;
    await service.run();
    expect(mocks.showInformationMessage).toHaveBeenCalledExactlyOnceWith(
      'A changes walkthrough is already being generated.'
    );
    expect(ensureServerStarted).toHaveBeenCalledTimes(2);
    finishStart();
    await second;
  });
});
