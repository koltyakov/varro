import { flush as flushSolid, createComponent, createSignal } from 'solid-js';
import { storePath } from '@solidjs/signals';
/* oxlint-disable anti-slop/no-module-mocking -- Only unrelated session navigation is stubbed; citation checks use the real bridge and binding. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { MarkdownRenderer, __resetMarkdownCachesForTests } from './MarkdownRenderer';
import { citationPathChecks } from '../lib/citation-path-checks';
import { citationSymbolLookups } from '../lib/citation-symbol-checks';
import { setState } from '../lib/state';
import { asRecord, getString, isString } from '../lib/runtime-values';
import { getFileTypeIcon } from './FileTypeIcon';

vi.mock('../hooks/useOpenCode', () => ({ selectSession: vi.fn() }));

// Path checks flush on a zero-delay timer; poll faster than the 50 ms default, same timeout.
function waitFor<T>(callback: () => T | Promise<T>) {
  return vi.waitFor(callback, { interval: 2 });
}

// Fast polls observe a result within milliseconds. Before asserting that a result was not applied,
// wait one frame so an incorrect deferred application would have run.
function nextFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
}

// Fast polls reuse a cache entry within milliseconds of storing it. Age the caches' clock so a
// reuse check also proves the entry outlives a short expiry.
function ageCitationCaches(ms = 250) {
  const now = Date.now.bind(Date);
  vi.spyOn(Date, 'now').mockImplementation(() => now() + ms);
}

describe('MarkdownRenderer exact citation validation', () => {
  let root: HTMLDivElement;
  let dispose: (() => void) | undefined;
  const send = vi.fn();

  beforeEach(() => {
    citationPathChecks.clear();
    flushSolid();
    citationSymbolLookups.clear();
    flushSolid();
    __resetMarkdownCachesForTests();
    send.mockReset();
    window.__sendToExtension = send;
    setState(storePath('activeSessionId', null));
    flushSolid();
    setState(storePath('sessions', []));
    flushSolid();
    setState(
      storePath('editorContext', {
        workspacePath: '/repo',
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    flushSolid();
    root = document.createElement('div');
    document.body.append(root);
  });

  afterEach(() => {
    dispose?.();
    flushSolid();
    dispose = undefined;
    root.remove();
    flushSolid();
    citationPathChecks.clear();
    flushSolid();
    citationSymbolLookups.clear();
    flushSolid();
    delete window.__sendToExtension;
    vi.restoreAllMocks();
  });

  function requests() {
    return send.mock.calls
      .map(([message]) => asRecord(message))
      .filter((message) => message?.type === 'api/request')
      .map((message) => asRecord(message?.payload));
  }

  async function respond(values: Array<string | null>, index = 0) {
    await waitFor(() => expect(requests().length).toBeGreaterThan(index));
    const request = requests()[index];
    const body = asRecord(request?.body);
    const paths = body?.paths;
    const firstPath = Array.isArray(paths) ? paths[0] : undefined;
    if (!isString(firstPath)) throw new Error('Expected a citation path batch');
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'api/response',
          payload: { id: request?.id, data: values },
        },
      })
    );
    await Promise.resolve();
    await Promise.resolve();
    await waitFor(() =>
      expect(
        citationPathChecks.peek(firstPath, {
          directory: getString(body?.directory) || undefined,
          sessionID: getString(body?.sessionID) || undefined,
        })
      ).not.toBeUndefined()
    );
  }

  it.each([
    ['src/app.ts', '/repo/src/app.ts'],
    ['/outside/app.ts', '/outside/app.ts'],
    ['app.ts', '/repo/app.ts'],
  ])('links an existing exact path %s only after validation', async (path, absolutePath) => {
    dispose = render(() => <MarkdownRenderer content={`Updated \`${path}\`.`} />, root);
    flushSolid();
    expect(root.querySelector('a[data-file]')).toBeNull();
    expect(root.querySelector('code')?.textContent).toBe(path);
    await respond([absolutePath]);
    flushSolid();
    await waitFor(() =>
      expect(root.querySelector('a[data-file]')?.getAttribute('href')).toBe(absolutePath)
    );
    flushSolid();
    expect(asRecord(requests()[0]?.body)).toEqual({ directory: '/repo', paths: [path] });
  });

  it.each([
    'missing.ts',
    'src/missing.ts',
    'app.ts',
    '/outside/missing.ts',
    'seedX/config.yaml',
    'pdf-source/65129.pdf',
    'pdf-source/__65129.pdf',
  ])('keeps missing citation %s as plain code without discovering namesakes', async (path) => {
    dispose = render(() => <MarkdownRenderer content={`Inspect \`${path}\`.`} />, root);
    flushSolid();
    const icon = root.querySelector<HTMLImageElement>('code.citation-path .file-path-icon');
    expect(icon?.getAttribute('src')).toBe(getFileTypeIcon(path));
    await respond([null]);
    await nextFrame();
    flushSolid();
    expect(root.querySelector('code.citation-path .file-path-icon')).toBe(icon);
    expect(root.querySelector('a[data-file]')).toBeNull();
    expect(root.querySelector('code')?.textContent).toBe(path);
    expect(send.mock.calls.some(([message]) => asRecord(message)?.type === 'vscode/open')).toBe(
      false
    );
  });

  it.each([
    ['/repo/src/app.ts', 'file:///repo/src/app.ts'],
    ['/other/reports/plan #1%?.md', 'file:///other/reports/plan%20%231%25%3F.md'],
    ['/repo/café.ts', 'file:///repo/caf%C3%A9.ts'],
    ['C:/repo/src/app.ts', 'file:///C:/repo/src/app.ts'],
    ['C:\\repo\\my files\\app.ts', 'file:///C:/repo/my%20files/app.ts'],
    ['\\\\server\\share\\my files\\app.ts', 'file://server/share/my%20files/app.ts'],
  ])('exports validated file %s as a native file drag', async (path, uri) => {
    dispose = render(() => <MarkdownRenderer content="[app.ts](src/app.ts#L10-L12)" />, root);
    flushSolid();
    await respond([path]);
    flushSolid();
    const anchor = root.querySelector<HTMLAnchorElement>('a[data-file]');
    await waitFor(() => expect(anchor?.dataset.fileValidated).toBe('true'));
    flushSolid();

    const data = new Map([
      ['text/plain', 'https://webview.invalid/src/app.ts:10-12'],
      ['text/uri-list', 'https://webview.invalid/src/app.ts:10-12'],
      ['text/html', '<a href="https://webview.invalid/src/app.ts:10-12">app.ts</a>'],
    ]);
    const transfer = {
      effectAllowed: 'uninitialized',
      clearData: () => data.clear(),
      setData: (type: string, value: string) => data.set(type, value),
    };
    const event = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: transfer });
    // Starting on the icon exercises delegated handling too.
    (anchor!.querySelector('.file-path-icon') ?? anchor!).dispatchEvent(event);
    flushSolid();

    expect(event.defaultPrevented).toBe(false);
    expect(transfer.effectAllowed).toBe('copy');
    expect(Object.fromEntries(data)).toEqual({
      'text/plain': path,
      'text/uri-list': uri,
      ResourceURLs: JSON.stringify([uri]),
    });
  });

  it.each(['{', '{}', '{"path":"relative/app.ts"}'])(
    'cancels file drags with invalid metadata %s',
    async (payload) => {
      dispose = render(() => <MarkdownRenderer content="[app.ts](src/app.ts)" />, root);
      flushSolid();
      await respond(['/repo/src/app.ts']);
      flushSolid();
      const anchor = root.querySelector<HTMLAnchorElement>('a[data-file]')!;
      anchor.dataset.file = payload;
      const setData = vi.fn();
      const event = new Event('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { setData } });

      anchor.dispatchEvent(event);
      flushSolid();

      expect(event.defaultPrevented).toBe(true);
      expect(setData).not.toHaveBeenCalled();
    }
  );

  it('opens the validated absolute target and preserves the cited line range', async () => {
    dispose = render(() => <MarkdownRenderer content="[app.ts](src/app.ts#L10-L12)" />, root);
    flushSolid();
    await respond(['/repo/src/app.ts']);
    flushSolid();
    const anchor = root.querySelector<HTMLAnchorElement>('a[data-file]');
    await waitFor(() => expect(anchor?.href).toContain('/repo/src/app.ts:10-12'));
    flushSolid();
    anchor?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open',
      payload: expect.objectContaining({
        path: '/repo/src/app.ts',
        line: 10,
        endLine: 12,
        exact: true,
      }),
    });
    const opened = send.mock.calls
      .map(([message]) => asRecord(message))
      .find((message) => message?.type === 'vscode/open');
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'vscode/open-result',
          payload: {
            requestId: asRecord(opened?.payload)?.requestId,
            status: 'opened',
          },
        },
      })
    );
    flushSolid();
  });

  const report = {
    label: 'example project',
    path: 'reports/Expose flexibility and resource efficiency.md',
    fragment: 'let-a-preview-start-only-the-host-it-needs',
  };
  const reportHref =
    'reports/Expose%20flexibility%20and%20resource%20efficiency.md#let-a-preview-start-only-the-host-it-needs';
  it.each([
    { ...report, content: `[example project](${reportHref})` },
    { ...report, content: `<a href="${reportHref}">example project</a>` },
    {
      content: '[Updated screenshots](tmp/bump/index.html#invalid)',
      label: 'Updated screenshots',
      path: 'tmp/bump/index.html',
      fragment: 'invalid',
    },
  ])(
    'validates the path and opens its fragment: $content',
    async ({ content, label, path, fragment }) => {
      dispose = render(() => <MarkdownRenderer content={content} />, root);
      flushSolid();
      expect(root.querySelector('a[href]')).toBeNull();
      await respond([`/repo/${path}`]);
      expect(asRecord(requests()[0]?.body)).toEqual({ directory: '/repo', paths: [path] });
      const anchor = root.querySelector<HTMLAnchorElement>('a[data-file]');
      expect(anchor?.textContent).toBe(label);
      expect(anchor?.hash).toBe(`#${fragment}`);
      anchor!.click();
      expect(send).toHaveBeenCalledWith({
        type: 'vscode/open',
        payload: expect.objectContaining({ path: `/repo/${path}`, fragment, exact: true }),
      });
    }
  );

  it('shows the readable report path and heading in the validated link tooltip', () =>
    withFakeTimers(async () => {
      const path = '/repo/reports/Expose flexibility.md';
      dispose = render(
        () => <MarkdownRenderer content="[report](reports/Expose%20flexibility.md#next-steps)" />,
        root
      );
      await respond([path]);
      const anchor = root.querySelector<HTMLAnchorElement>('a[data-file]')!;
      expect(anchor.getAttribute('href')).toBe('/repo/reports/Expose%20flexibility.md#next-steps');
      anchor.dispatchEvent(new MouseEvent('mouseenter'));
      await vi.advanceTimersByTimeAsync(400);
      flushSolid();
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(`${path}#next-steps`);
      anchor.dispatchEvent(new MouseEvent('mouseleave'));
      flushSolid();
    }));

  it('renders streaming text while checks are pending and reuses checks across appends', async () => {
    const [content, setContent] = createSignal('Updated `src/app.ts`.\n\nWorking');
    dispose = render(
      () =>
        createComponent(MarkdownRenderer, {
          get content() {
            return content();
          },
          forceStreaming: true,
        }),
      root
    );
    flushSolid();
    await waitFor(() => expect(requests()).toHaveLength(1));
    flushSolid();
    setContent('Updated `src/app.ts`.\n\nWorking without waiting for the filesystem.');
    flushSolid();
    await waitFor(() => expect(root.textContent).toContain('without waiting for the filesystem'));
    flushSolid();
    expect(root.querySelector('a[data-file]')).toBeNull();
    await respond(['/repo/src/app.ts']);
    flushSolid();
    await waitFor(() => expect(root.querySelector('a[data-file]')).not.toBeNull());
    flushSolid();
    const anchor = root.querySelector('a[data-file]');
    setContent('Updated `src/app.ts`.\n\nWorking without waiting for the filesystem. More text.');
    flushSolid();
    await waitFor(() => expect(root.textContent).toContain('More text.'));
    flushSolid();
    expect(root.querySelector('a[data-file]')).toBe(anchor);
    expect(requests()).toHaveLength(1);
  });

  it('reuses cached checks across virtual remounts without restoring unvalidated links', async () => {
    dispose = render(
      () => <MarkdownRenderer content="`src/app.ts` and `missing.ts`" cacheByContent />,
      root
    );
    flushSolid();
    await respond(['/repo/src/app.ts', null]);
    flushSolid();
    await waitFor(() => expect(root.querySelectorAll('a[data-file]')).toHaveLength(1));
    flushSolid();
    ageCitationCaches();
    dispose();
    flushSolid();
    root.replaceChildren();
    flushSolid();
    dispose = render(
      () => <MarkdownRenderer content="`src/app.ts` and `missing.ts`" cacheByContent />,
      root
    );
    flushSolid();
    expect(root.querySelectorAll('a[data-file]')).toHaveLength(1);
    expect(root.querySelector('code')?.textContent).toBe('missing.ts');
    expect(root.querySelector('code.citation-path .file-path-icon')?.getAttribute('src')).toBe(
      getFileTypeIcon('missing.ts')
    );
    expect(requests()).toHaveLength(1);
  });

  it('ignores a late result after the component is disposed', async () => {
    dispose = render(() => <MarkdownRenderer content="`src/app.ts`" />, root);
    flushSolid();
    await waitFor(() => expect(requests()).toHaveLength(1));
    flushSolid();
    dispose();
    flushSolid();
    dispose = undefined;
    await respond(['/repo/src/app.ts']);
    await nextFrame();
    flushSolid();
    expect(root.querySelector('a[data-file]')).toBeNull();
  });

  it('does not apply a pending validation from the previous session project directory', async () => {
    const [directory, setDirectory] = createSignal('/repo-a');
    dispose = render(
      () =>
        createComponent(MarkdownRenderer, {
          content: '`src/app.ts`',
          get directory() {
            return directory();
          },
        }),
      root
    );
    flushSolid();
    await waitFor(() => expect(requests()).toHaveLength(1));
    flushSolid();
    const oldCode = root.querySelector('code');
    setDirectory('/repo-b');
    flushSolid();
    await waitFor(() => expect(root.querySelector('code')).not.toBe(oldCode));
    flushSolid();
    await respond(['/repo-a/src/app.ts']);
    await nextFrame();
    flushSolid();
    expect(root.querySelector('a[data-file]')).toBeNull();
    await respond(['/repo-b/src/app.ts'], 1);
    flushSolid();
    await waitFor(() =>
      expect(root.querySelector('a[data-file]')?.getAttribute('href')).toBe('/repo-b/src/app.ts')
    );
    flushSolid();
    expect(asRecord(requests()[1]?.body)?.directory).toBe('/repo-b');
  });

  it('does not validate fenced examples or external links', async () => {
    dispose = render(
      () => (
        <MarkdownRenderer content={'```text\nsrc/example.ts\n```\n\n[Docs](https://example.com)'} />
      ),
      root
    );
    flushSolid();
    expect(root.querySelector('pre code')?.textContent?.trim()).toBe('src/example.ts');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com');
    await new Promise((resolve) => setTimeout(resolve, 10));
    flushSolid();
    expect(requests()).toHaveLength(0);
  });

  async function respondSymbols(values: unknown[], index = 0) {
    await waitFor(() => expect(requests().length).toBeGreaterThan(index));
    const request = requests()[index];
    expect(request?.path).toBe('/varro/citation-symbols');
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'api/response',
          payload: { id: request?.id, data: values },
        },
      })
    );
    await Promise.resolve();
    await Promise.resolve();
  }

  it('resolves the issue 51 functions and class but leaves grouped prose alone', async () => {
    dispose = render(
      () => (
        <MarkdownRenderer
          content={
            '`transporter / franka / clip`, `loss_weights()`, `soft_updates()`, `stack_on_channel()`, `CustomMultiTaskRLBenchEnv`'
          }
          cacheByContent
        />
      ),
      root
    );
    flushSolid();
    const codes = [...root.querySelectorAll('code')];
    expect(root.querySelector('a')).toBeNull();
    await respondSymbols([
      { path: '/repo/loss.py', line: 12 },
      { path: '/repo/agent.py', line: 34 },
      { path: '/repo/stack.py', line: 56 },
      { path: '/repo/env.py', line: 78 },
    ]);
    flushSolid();
    await waitFor(() => expect(root.querySelectorAll('a[data-file]')).toHaveLength(4));
    flushSolid();
    expect([...root.querySelectorAll('code')]).toEqual(codes);
    expect(codes[0]?.parentElement?.tagName).not.toBe('A');
    expect(asRecord(requests()[0]?.body)).toEqual({
      directory: '/repo',
      symbols: [
        'loss_weights()',
        'soft_updates()',
        'stack_on_channel()',
        'CustomMultiTaskRLBenchEnv',
      ],
    });
    const anchor = root.querySelector<HTMLAnchorElement>('a[data-file]')!;
    anchor.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'vscode/open',
      payload: expect.objectContaining({
        path: '/repo/loss.py',
        line: 12,
        exact: true,
      }),
    });
  });

  it.each([null, { path: 'relative.py', line: 1 }, { path: '/repo/loss.py', line: 0 }])(
    'leaves unresolved or malformed symbol results inert: %j',
    async (value) => {
      dispose = render(() => <MarkdownRenderer content="`loss_weights()`" />, root);
      flushSolid();
      const code = root.querySelector('code');
      await respondSymbols([value]);
      await nextFrame();
      flushSolid();
      expect(root.querySelector('a')).toBeNull();
      expect(root.querySelector('code')).toBe(code);
    }
  );

  // Mirrors CitationSymbolLookups.RETRY_DELAYS_MS: about one minute in total.
  const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

  async function withFakeTimers(run: () => Promise<void>) {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  }

  it('resolves a lookup that stays pending past several retries for the rendered node', () =>
    withFakeTimers(async () => {
      dispose = render(() => <MarkdownRenderer content="`loss_weights()`" />, root);
      const code = root.querySelector('code');
      // The extension reports a timed-out or concurrency-skipped lookup as pending.
      for (const [index, delay] of RETRY_DELAYS_MS.slice(0, 5).entries()) {
        await respondSymbols(['pending'], index);
        expect(root.querySelector('a')).toBeNull();
        await vi.advanceTimersByTimeAsync(delay);
      }
      // About 30s after the first request, beyond the old 5s retry window.
      await respondSymbols([{ path: '/repo/loss.py', line: 12 }], 5);
      await waitFor(() => expect(root.querySelector('a[data-file]')).not.toBeNull());
      expect(root.querySelector('a code')).toBe(code);
      expect(root.querySelector('a')?.getAttribute('href')).toBe('/repo/loss.py:12');
    }));

  it('shares one bounded retry chain across remounts and pauses after exhaustion', () =>
    withFakeTimers(async () => {
      const mount = () => render(() => <MarkdownRenderer content="`loss_weights()`" />, root);
      dispose = mount();
      for (const [index, delay] of RETRY_DELAYS_MS.entries()) {
        await respondSymbols(['pending'], index);
        if (index === 2) {
          // A remounted row joins the running chain instead of starting another one.
          dispose();
          root.replaceChildren();
          dispose = mount();
        }
        await vi.advanceTimersByTimeAsync(delay);
      }
      await respondSymbols(['pending'], RETRY_DELAYS_MS.length);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(requests()).toHaveLength(RETRY_DELAYS_MS.length + 1);
      expect(root.querySelector('a')).toBeNull();

      // Within the exhausted pause, remounts stay inert; afterwards a fresh chain starts.
      dispose();
      root.replaceChildren();
      dispose = mount();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(requests()).toHaveLength(RETRY_DELAYS_MS.length + 1);
      await vi.advanceTimersByTimeAsync(10_000);
      dispose();
      root.replaceChildren();
      dispose = mount();
      await respondSymbols([{ path: '/repo/loss.py', line: 12 }], RETRY_DELAYS_MS.length + 1);
      await waitFor(() => expect(root.querySelector('a[data-file]')).not.toBeNull());
    }));

  it('stops polling when no rendered node remains and never retries a miss', () =>
    withFakeTimers(async () => {
      dispose = render(() => <MarkdownRenderer content="`stack_on_channel()`" />, root);
      await respondSymbols(['pending']);
      dispose();
      dispose = undefined;
      root.replaceChildren();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(requests()).toHaveLength(1);

      // A later remount starts a fresh chain for the unresolved symbol.
      dispose = render(() => <MarkdownRenderer content="`stack_on_channel()`" />, root);
      await respondSymbols([{ path: '/repo/stack.py', line: 56 }], 1);
      await waitFor(() => expect(root.querySelector('a[data-file]')).not.toBeNull());
      dispose();
      root.replaceChildren();

      dispose = render(() => <MarkdownRenderer content="`soft_updates()`" />, root);
      await respondSymbols([null], 2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(requests()).toHaveLength(3);
      expect(root.querySelector('a')).toBeNull();
    }));

  it('reuses symbol results across appends and remounts without replacing code nodes', async () => {
    const [content, setContent] = createSignal('`loss_weights()`\n\nWorking');
    const mount = () => render(() => <MarkdownRenderer content={content()} />, root);
    dispose = mount();
    flushSolid();
    await respondSymbols([{ path: '/repo/loss.py', line: 12 }]);
    flushSolid();
    await waitFor(() => expect(root.querySelector('a')).not.toBeNull());
    flushSolid();
    const anchor = root.querySelector('a');
    ageCitationCaches();
    setContent('`loss_weights()`\n\nWorking on more text');
    flushSolid();
    await waitFor(() => expect(root.textContent).toContain('more text'));
    flushSolid();
    expect(root.querySelector('a')).toBe(anchor);
    dispose();
    flushSolid();
    root.replaceChildren();
    flushSolid();
    dispose = mount();
    flushSolid();
    expect(root.querySelector('a')?.getAttribute('href')).toBe('/repo/loss.py:12');
    expect(requests()).toHaveLength(1);
  });

  it('ignores symbol results from a replaced project or disposed component', async () => {
    const [directory, setDirectory] = createSignal('/repo-a');
    dispose = render(
      () => <MarkdownRenderer content="`loss_weights()`" directory={directory()} />,
      root
    );
    flushSolid();
    await waitFor(() => expect(requests()).toHaveLength(1));
    flushSolid();
    const oldCode = root.querySelector('code');
    setDirectory('/repo-b');
    flushSolid();
    await waitFor(() => expect(root.querySelector('code')).not.toBe(oldCode));
    flushSolid();
    await respondSymbols([{ path: '/repo-a/loss.py', line: 12 }]);
    await nextFrame();
    flushSolid();
    expect(root.querySelector('a')).toBeNull();
    await waitFor(() => expect(requests()).toHaveLength(2));
    flushSolid();
    dispose();
    flushSolid();
    dispose = undefined;
    await respondSymbols([{ path: '/repo-b/loss.py', line: 12 }], 1);
    await nextFrame();
    flushSolid();
    expect(root.querySelector('a')).toBeNull();
  });

  it('activates cached symbols in a detached stable append before attaching its nodes', async () => {
    const [content, setContent] = createSignal('`loss_weights()`\n\nWorking');
    dispose = render(() => <MarkdownRenderer content={content()} />, root);
    flushSolid();
    await respondSymbols([{ path: '/repo/loss.py', line: 12 }]);
    flushSolid();
    await waitFor(() => expect(root.querySelectorAll('a[data-file]')).toHaveLength(1));
    flushSolid();
    ageCitationCaches();
    setContent('`loss_weights()`\n\nAlso `loss_weights()`\n\nWorking');
    flushSolid();
    await waitFor(() => expect(root.querySelectorAll('a[data-file]')).toHaveLength(2));
    flushSolid();
    expect(requests()).toHaveLength(1);
  });

  it('does not trust symbol markers authored in raw HTML', async () => {
    dispose = render(
      () => (
        <MarkdownRenderer content={'<code data-citation-symbol="forged">loss_weights()</code>'} />
      ),
      root
    );
    flushSolid();
    expect(root.querySelector('code[data-citation-symbol]')).toBeNull();
    await new Promise((done) => setTimeout(done, 10));
    flushSolid();
    expect(requests()).toHaveLength(0);
  });

  it('does not look up fenced symbols, illustrative groups, ordinary code, or disabled linkification', async () => {
    dispose = render(
      () => (
        <MarkdownRenderer
          content={
            '```python\nloss_weights()\n```\n\n`transporter / franka / clip` and `value`\n\nFor example, `loss_weights()`.'
          }
        />
      ),
      root
    );
    flushSolid();
    await new Promise((done) => setTimeout(done, 10));
    flushSolid();
    expect(requests()).toHaveLength(0);
    dispose();
    flushSolid();
    root.replaceChildren();
    flushSolid();
    dispose = render(
      () => <MarkdownRenderer content="`loss_weights()`" disablePathLinkify />,
      root
    );
    flushSolid();
    await new Promise((done) => setTimeout(done, 10));
    flushSolid();
    expect(requests()).toHaveLength(0);
  });
});
