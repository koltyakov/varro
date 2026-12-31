import { ariaBoolean } from '../lib/aria';
import {
  createEffect,
  For,
  Show,
  createMemo,
  createSignal,
  createUniqueId,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import { Portal } from '@solidjs/web';
import type { BackgroundProcess } from '../../shared/background-process';
import { createActiveCommandTitle } from '../lib/active-command-title';
import { client } from '../lib/client';
import { useSecondClock } from '../lib/clock';
import { modalFocus } from '../lib/modal-focus';
import { formatElapsedClock } from '../lib/time-format';
import { navArrowRightIcon, terminalIcon, xmarkIcon } from '../lib/ui-icons';
import { Notice } from './Notice';
import { UiIcon } from './UiIcon';
import { CopyIconButton } from './CopyIconButton';
import { TerminalText, terminalText } from '../lib/terminal-text';
import { recheckSessionStatus } from '../hooks/useOpenCode';
import { captureSessionStatusSnapshotTime, sessionStore } from '../lib/stores/session-store';

const RETAINED_OUTPUT_CHARS = 128 * 1024;
const POLL_INTERVAL_MS = 1_000;

type ProcessLog = {
  text: string;
  cursor: number;
  size: number;
  truncated: boolean;
  parser: TerminalText;
};

export function BackgroundProcessDialog(props: {
  sessionID: string;
  directory?: string;
  processID?: string;
  onClose: () => void;
}) {
  const [processes, setProcesses] = createSignal<BackgroundProcess[]>([]);
  const [availableIDs, setAvailableIDs] = createSignal(new Set<string>());
  const [selectedID, setSelectedID] = createSignal<string | null>(props.processID ?? null);
  const [logs, setLogs] = createSignal(new Map<string, ProcessLog>());
  const [listError, setListError] = createSignal<string | null>(null);
  const [outputError, setOutputError] = createSignal<string | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  const [retry, setRetry] = createSignal(0);
  const [actionPending, setActionPending] = createSignal(false);
  const [actionError, setActionError] = createSignal<string | null>(null);
  const actionController = new AbortController();
  let actionRevision = 0;
  const [wrapOutput, setWrapOutput] = createSignal(false);
  const [followOutput, setFollowOutput] = createSignal(true);
  const [commandExpanded, setCommandExpanded] = createSignal(false);
  const commandBodyID = createUniqueId();
  // oxlint-disable-next-line no-unassigned-vars
  let outputElement: HTMLPreElement | undefined;
  let dialogElement: HTMLElement | undefined;
  let previousOutputScrollTop = 0;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    actionController.abort();
  });
  const selectedIndex = createMemo(() => processes().findIndex((item) => item.id === selectedID()));
  const selectedProcess = createMemo(() => processes()[selectedIndex()]);
  const selectedStatus = createMemo(() =>
    availableIDs().has(selectedID() ?? '') ? selectedProcess()?.status : undefined
  );
  // oxlint-disable-next-line no-unassigned-vars
  let selectedCommandElement: HTMLSpanElement | undefined;
  const selectedTitle = createActiveCommandTitle(
    () => {
      const process = selectedProcess();
      return process && selectedStatus() === 'running'
        ? { command: process.command, sessionID: props.sessionID }
        : null;
    },
    () => selectedCommandElement
  );
  const selectedLog = createMemo(() => logs().get(selectedID() ?? ''));
  const commandOffsets = createMemo(() => sharedCommandOffsets(processes()));
  const waitHint = () =>
    selectedProcess()?.service
      ? 'Runs independently. Chat does not wait for this process.'
      : 'Chat waits for this process and its completion response.';
  createEffect(selectedIndex, () => {
    dialogElement?.querySelector('.background-process-list-item.is-selected')?.scrollIntoView?.({
      block: 'nearest',
    });
  });
  createEffect(selectedID, () => {
    setFollowOutput(true);
    setCommandExpanded(false);
  });
  createEffect(
    () => [selectedLog(), wrapOutput(), followOutput()],
    () => {
      queueMicrotask(() => {
        if (!disposed && outputElement && followOutput()) {
          outputElement.scrollTop = outputElement.scrollHeight;
          previousOutputScrollTop = outputElement.scrollTop;
        }
      });
    }
  );
  const now = useSecondClock(() =>
    processes().some((process) => availableIDs().has(process.id) && process.status === 'running')
  );

  createEffect(
    () => [props.sessionID, props.directory, retry()] as const,
    ([sessionID, directory]) => {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const poll = async () => {
        if (document.hidden || untrack(actionPending)) {
          timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
          return;
        }
        try {
          const revision = actionRevision;
          const next = await client.session.backgroundProcesses(sessionID, {
            directory,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (revision !== actionRevision) {
            timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
            return;
          }
          const ids = new Set(next.map((process) => process.id));
          // Keep inspected processes and logs after server cleanup and the assistant handoff.
          (() => {
            setProcesses((previous) => {
              const previousByID = new Map(previous.map((process) => [process.id, process]));
              return [
                ...next
                  .map((process) => {
                    const existing = previousByID.get(process.id);
                    return existing && sameProcess(existing, process) ? existing : process;
                  })
                  .toSorted(
                    (a, b) =>
                      Number(b.status === 'running') - Number(a.status === 'running') ||
                      b.time.started - a.time.started
                  ),
                ...previous.filter((process) => !ids.has(process.id)),
              ];
            });
            setAvailableIDs(ids);
            setLoaded(true);
            setListError(null);
            if (!untrack(selectedID))
              setSelectedID(
                next.find((process) => process.status === 'running')?.id ?? next[0]?.id ?? null
              );
          })();
          timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
        } catch (error) {
          if (!controller.signal.aborted)
            setListError(error instanceof Error ? error.message : String(error));
        }
      };
      void poll();

      return () => {
        controller.abort();
        clearTimeout(timer);
      };
    }
  );

  createEffect(
    () => [selectedID(), selectedStatus(), props.sessionID, props.directory, retry()] as const,
    ([id, status, sessionID, directory]) => {
      setOutputError(null);
      if (!id || !status) return;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const poll = async () => {
        if (document.hidden) {
          timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
          return;
        }
        try {
          const previous = untrack(logs).get(id);
          const output = await client.session.backgroundProcessOutput(sessionID, id, {
            directory,
            cursor: previous?.cursor,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          const parser = previous?.parser ?? new TerminalText();
          const combined = (previous?.text ?? '') + parser.append(output.output);
          const log: ProcessLog = {
            parser,
            text: combined.slice(-RETAINED_OUTPUT_CHARS),
            cursor: output.cursor,
            size: output.size,
            truncated: Boolean(
              previous?.truncated || output.truncated || combined.length > RETAINED_OUTPUT_CHARS
            ),
          };
          if (
            !previous ||
            output.output ||
            previous.cursor !== log.cursor ||
            previous.size !== log.size ||
            previous.truncated !== log.truncated
          )
            setLogs((current) => new Map(current).set(id, log));
          if (status === 'running' || output.cursor < output.size)
            timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
        } catch (error) {
          if (!controller.signal.aborted)
            setOutputError(error instanceof Error ? error.message : String(error));
        }
      };
      void poll();

      return () => {
        controller.abort();
        clearTimeout(timer);
      };
    }
  );

  const elapsed = (process: BackgroundProcess) => {
    const end =
      process.time.completed ?? (availableIDs().has(process.id) ? now() : process.time.started);
    return formatElapsedClock(Math.max(0, Math.floor((end - process.time.started) / 1000)));
  };
  const statusLabel = (process: BackgroundProcess) => {
    if (!availableIDs().has(process.id)) return 'No longer available';
    if (process.status === 'exited')
      return process.exit === undefined ? 'Exited' : `Exited (${process.exit})`;
    if (process.status === 'timeout') return 'Timed out';
    if (process.status === 'killed') return 'Killed';
    if (process.service) return 'Service running';
    return process.stuck ? 'Possibly stuck' : 'Running';
  };

  const changeProcess = async (process: BackgroundProcess, service?: boolean) => {
    if (actionPending()) return;
    const focusedControl = document.activeElement;
    if (focusedControl instanceof HTMLElement && dialogElement?.contains(focusedControl))
      dialogElement.focus({ preventScroll: true });
    setActionPending(true);
    setActionError(null);
    actionRevision++;
    let closeAfterStop = false;
    try {
      const options = { directory: props.directory, signal: actionController.signal };
      if (service === undefined)
        await client.session.stopBackgroundProcess(props.sessionID, process.id, options);
      else
        await client.session.setBackgroundProcessService(
          props.sessionID,
          process.id,
          service,
          options
        );
      if (actionController.signal.aborted) return;
      if (service === undefined) {
        setAvailableIDs((ids) => {
          const next = new Set(ids);
          next.delete(process.id);
          return next;
        });
        closeAfterStop = !processes().some(
          (candidate) =>
            candidate.id !== process.id &&
            availableIDs().has(candidate.id) &&
            candidate.status === 'running'
        );
      } else
        setProcesses((current) =>
          current.map((candidate) =>
            candidate.id === process.id ? { ...candidate, service } : candidate
          )
        );
      const snapshotStartedAt = captureSessionStatusSnapshotTime();
      const statuses = await client.session.status({
        fresh: true,
        signal: actionController.signal,
      });
      if (actionController.signal.aborted) return;
      sessionStore.setSessionStatuses(statuses, { snapshotStartedAt });
      await recheckSessionStatus(props.sessionID);
    } catch (error) {
      if (!actionController.signal.aborted)
        setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      actionRevision++;
      if (!actionController.signal.aborted) {
        setActionPending(false);
        if (closeAfterStop) props.onClose();
        else
          onSettled(() => {
            if (
              document.activeElement === dialogElement &&
              focusedControl instanceof HTMLElement &&
              focusedControl.isConnected &&
              !focusedControl.hasAttribute('disabled')
            )
              focusedControl.focus({ preventScroll: true });
          });
      }
    }
  };

  const focus = modalFocus({ preventScrollOnRestore: true });
  return (
    <Portal>
      <div
        class="background-process-overlay"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            props.onClose();
          }
        }}
      >
        <section
          class={['background-process-dialog', { 'has-multiple': processes().length > 1 }]}
          role="dialog"
          aria-modal="true"
          aria-labelledby="background-process-title"
          ref={(element) => {
            dialogElement = element;
            focus(element);
          }}
        >
          <header class="background-process-dialog-header">
            <h2 id="background-process-title">
              Background processes
              <Show when={processes().length > 1}>
                <span class="background-process-count"> ({processes().length})</span>
              </Show>
            </h2>
            <button
              type="button"
              class="background-process-close"
              aria-label="Close background process details"
              onClick={props.onClose}
            >
              <UiIcon source={xmarkIcon} width={16} height={16} aria-hidden="true" />
            </button>
          </header>
          <Show when={listError()}>
            {(error) => (
              <Notice
                tone="error"
                class="background-process-error"
                message={terminalText(error())}
                action={
                  <button type="button" onClick={() => setRetry((value) => value + 1)}>
                    Retry
                  </button>
                }
              />
            )}
          </Show>
          <Show
            when={processes().length > 0}
            fallback={
              <p class="background-process-empty">
                {loaded()
                  ? 'No background processes are available for this session.'
                  : listError()
                    ? 'Could not load background processes.'
                    : 'Loading background processes...'}
              </p>
            }
          >
            <div class="background-process-dialog-body">
              <nav class="background-process-list" aria-label="Background processes">
                <For each={processes().map((process) => process.id)}>
                  {(id) => (
                    <Show when={processes().find((process) => process.id === id)}>
                      {(process) => (
                        <button
                          type="button"

                          class={[
                            'background-process-list-item',
                            { 'is-selected': selectedID() === id },
                          ]}
                          title={process().command}
                          aria-pressed={ariaBoolean(selectedID() === id)}
                          onClick={() => setSelectedID(id)}
                        >
                          <ProcessListCommand
                            command={process().command}
                            sessionID={props.sessionID}
                            running={availableIDs().has(id) && process().status === 'running'}
                            sharedOffset={commandOffsets().get(process().command)}
                          />
                          <span class="background-process-meta">
                            <span>
                              {statusLabel(process())} ·{' '}
                              <span class="background-process-list-duration">
                                {availableIDs().has(id) || process().time.completed !== undefined
                                  ? elapsed(process())
                                  : 'Log retained'}
                              </span>
                            </span>
                            <Show when={process().pid !== undefined}>
                              <span class="background-process-pid">PID {process().pid}</span>
                            </Show>
                          </span>
                        </button>
                      )}
                    </Show>
                  )}
                </For>
              </nav>
              <Show when={selectedProcess()}>
                {(process) => (
                  <div class="background-process-detail">
                    <div class="background-process-command-card chat-tool-invocation-part">
                      <div class="tool-invocation-header-shell has-command-copy">
                        <button
                          type="button"
                          class="background-process-command-toggle tool-invocation-header"
                          aria-label={commandExpanded() ? 'Collapse command' : 'Expand command'}
                          aria-expanded={ariaBoolean(commandExpanded())}
                          aria-controls={commandBodyID}
                          onClick={() => setCommandExpanded((value) => !value)}
                        >
                          <UiIcon source={terminalIcon} class="tool-call-icon" aria-hidden="true" />
                          <span
                            ref={selectedCommandElement}
                            class="background-process-detail-command tool-invocation-title"
                            title={selectedTitle() ? process().command : undefined}
                          >
                            {selectedTitle() ?? process().command}
                          </span>
                          <span class="background-process-command-label">Command</span>
                          <span class="background-process-directory" title={process().cwd}>
                            {process().cwd}
                          </span>
                          <Show
                            when={
                              availableIDs().has(process().id) ||
                              process().time.completed !== undefined
                            }
                          >
                            <span class="background-process-duration">{elapsed(process())}</span>
                          </Show>
                          <UiIcon
                            source={navArrowRightIcon}

                            class={['tool-invocation-chevron', { expanded: commandExpanded() }]}
                            aria-hidden="true"
                          />
                        </button>
                        <CopyIconButton text={process().command} label="command" />
                      </div>
                      <Show when={commandExpanded()}>
                        <div id={commandBodyID} class="tool-invocation-detail">
                          <div class="terminal-command-card">
                            <div class="terminal-command-row terminal-command-row-output">
                              <pre class="terminal-command-text" aria-label="Full command">
                                {process().command}
                              </pre>
                            </div>
                          </div>
                        </div>
                      </Show>
                    </div>
                    <div class="background-process-meta background-process-detail-meta">
                      {statusLabel(process())} · {process().cwd}
                      <Show when={process().pid !== undefined}> · PID {process().pid}</Show>
                    </div>
                    <Show when={process().signal}>
                      <div class="background-process-meta">Signal {process().signal}</div>
                    </Show>
                    <Show when={!availableIDs().has(process().id)}>
                      <p>Removed by server. Output retained.</p>
                    </Show>
                    <Show
                      when={
                        availableIDs().has(process().id) &&
                        process().status === 'running' &&
                        !process().service &&
                        process().stuck
                      }
                    >
                      {(reason) => (
                        <div class="background-process-stuck" role="note">
                          Possibly stuck: {reason()} Varro never stops it automatically.
                        </div>
                      )}
                    </Show>
                    <div class="background-process-controls">
                      <label title={waitHint()}>
                        <input
                          type="checkbox"
                          checked={!process().service}
                          disabled={
                            actionPending() ||
                            !availableIDs().has(process().id) ||
                            process().status !== 'running'
                          }
                          onChange={(event) => {
                            const service = !event.currentTarget.checked;
                            event.currentTarget.checked = !process().service;
                            void changeProcess(process(), service);
                          }}
                        />
                        Wait for completion
                      </label>
                      <div class="background-process-actions">
                        <button
                          type="button"
                          disabled={
                            actionPending() ||
                            !availableIDs().has(process().id) ||
                            process().status !== 'running'
                          }
                          onClick={() => void changeProcess(process())}
                        >
                          Stop process
                        </button>
                      </div>
                    </div>
                    <div class="background-process-meta background-process-wait-hint">
                      {waitHint()}
                    </div>
                    <Show when={actionError()}>
                      {(error) => (
                        <Notice
                          tone="error"
                          class="background-process-error"
                          message={terminalText(error())}
                        />
                      )}
                    </Show>
                    <Show when={outputError()}>
                      {(error) => (
                        <Notice
                          tone="error"
                          class="background-process-error"
                          message={terminalText(error())}
                          action={
                            <button type="button" onClick={() => setRetry((value) => value + 1)}>
                              Retry
                            </button>
                          }
                        />
                      )}
                    </Show>
                    <Show when={selectedLog()?.truncated}>
                      <div class="background-process-meta">
                        Earlier output omitted. Showing the latest retained output.
                      </div>
                    </Show>
                    <div class="background-process-console">
                      <div class="background-process-output-toolbar">
                        <span class="background-process-meta">Output</span>
                        <div class="background-process-output-actions">
                          <button
                            type="button"
                            aria-label="Wrap output lines"
                            aria-pressed={ariaBoolean(wrapOutput())}
                            title="Wrap long output lines"
                            onClick={() => setWrapOutput((value) => !value)}
                          >
                            Wrap
                          </button>
                          <button
                            type="button"
                            aria-label="Follow output"
                            aria-pressed={ariaBoolean(followOutput())}
                            title={
                              followOutput()
                                ? 'Pause following new output'
                                : 'Scroll to the latest output and keep following'
                            }
                            onClick={() => setFollowOutput((value) => !value)}
                          >
                            {followOutput() ? 'Following' : 'Follow'}
                          </button>
                        </div>
                      </div>
                      <pre
                        ref={outputElement}

                        class={['background-process-output', { 'is-wrapped': wrapOutput() }]}
                        tabindex="0"
                        aria-label="Process output"
                        onScroll={(event) => {
                          const element = event.currentTarget;
                          if (element.scrollTop === previousOutputScrollTop) return;
                          previousOutputScrollTop = element.scrollTop;
                          setFollowOutput(
                            element.scrollTop + element.clientHeight >= element.scrollHeight - 8
                          );
                        }}
                      >
                        {selectedLog()?.text ||
                          (selectedLog()
                            ? 'No output yet.'
                            : outputError()
                              ? 'Output unavailable.'
                              : availableIDs().has(process().id)
                                ? 'Loading output...'
                                : 'No output was loaded before this process was removed.')}
                      </pre>
                    </div>
                    <Show when={(selectedLog()?.cursor ?? 0) < (selectedLog()?.size ?? 0)}>
                      <div class="background-process-meta">Loading remaining output...</div>
                    </Show>
                  </div>
                )}
              </Show>
            </div>
          </Show>
        </section>
      </div>
    </Portal>
  );
}

/** A running process shows its title. Other commands fold the start they share with another row. */
function ProcessListCommand(props: {
  command: string;
  sessionID: string;
  running: boolean;
  sharedOffset?: number;
}) {
  // oxlint-disable-next-line no-unassigned-vars
  let element: HTMLSpanElement | undefined;
  const title = createActiveCommandTitle(
    () => (props.running ? { command: props.command, sessionID: props.sessionID } : null),
    () => element
  );
  return (
    <span ref={element} class="background-process-command">
      <Show when={!title() && props.sharedOffset} fallback={title() ?? props.command}>
        {(offset) => (
          <>
            <span class="background-process-prefix">{props.command.slice(0, offset())}</span>
            <span class="background-process-ellipsis" aria-hidden="true">
              …{' '}
            </span>
            {props.command.slice(offset())}
          </>
        )}
      </Show>
    </span>
  );
}

// Adjacent distinct commands in sorted order share the longest prefixes. Keep a few
// words of context before the difference when the narrow list folds a long prefix.
function sharedCommandOffsets(processes: BackgroundProcess[]): Map<string, number> {
  const commands = [...new Set(processes.map((process) => process.command))].toSorted();
  const offsets = new Map<string, number>();
  let graphemes: Intl.Segmenter | undefined;
  for (let i = 1; i < commands.length; i++) {
    const a = commands[i - 1]!;
    const b = commands[i]!;
    let shared = 0;
    while (shared < a.length && a[shared] === b[shared]) shared++;
    if (shared < 24) continue;
    const start = shared - 20;
    const space = a.slice(start, shared).search(/\s/);
    const offset = space < 0 ? start : start + space + 1;
    for (const command of [a, b]) {
      if (offset >= command.length || offset <= (offsets.get(command) ?? 0)) continue;
      // The shared prefix itself can end mid-emoji. Find the boundary in each full command.
      graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      const boundary = graphemes.segment(command).containing(offset)?.index;
      if (boundary) offsets.set(command, boundary);
    }
  }
  return offsets;
}

function sameProcess(a: BackgroundProcess, b: BackgroundProcess): boolean {
  return (
    a.id === b.id &&
    a.status === b.status &&
    a.command === b.command &&
    a.cwd === b.cwd &&
    a.pid === b.pid &&
    a.exit === b.exit &&
    a.signal === b.signal &&
    a.service === b.service &&
    a.time.started === b.time.started &&
    a.time.completed === b.time.completed
  );
}
