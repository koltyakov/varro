import { For, Show } from 'solid-js';
import type { BackgroundProcess } from '../../../shared/background-process';
import { createActiveCommandTitle } from '../../lib/active-command-title';
import { openBackgroundProcessView } from '../../lib/background-process-view';
import { terminalIcon } from '../../lib/ui-icons';
import { UiIcon } from '../UiIcon';

export function BackgroundServices(props: {
  sessionID: string | null;
  directory?: string;
  /** Services to list: `null` shows their count only, undefined shows nothing yet. */
  services: readonly BackgroundProcess[] | null | undefined;
  count: number;
}) {
  const inspect = (processID?: string) => {
    if (props.sessionID) openBackgroundProcessView(props.sessionID, props.directory, processID);
  };
  return (
    <Show
      when={
        props.sessionID && props.count > 0 && (props.services === null || props.services?.length)
      }
    >
      <div class="chat-queue-container chat-background-services">
        <div class="chat-queue-list" role="list" aria-label="Background services">
          <Show
            when={props.services}
            fallback={
              <div role="listitem">
                <button
                  type="button"
                  class="chat-queue-item chat-background-service"
                  onClick={() => inspect()}
                >
                  <span class="chat-queue-body">
                    <span class="chat-background-service-icon" aria-hidden="true">
                      <UiIcon source={terminalIcon} width={12} height={12} />
                    </span>
                    <span class="chat-queue-label">
                      {props.count} background {props.count === 1 ? 'service' : 'services'}
                    </span>
                  </span>
                  <span class="chat-background-service-status">Running</span>
                </button>
              </div>
            }
          >
            <For each={props.services}>
              {(process) => (
                <BackgroundServiceRow
                  process={process}
                  sessionID={props.sessionID!}
                  onInspect={() => inspect(process.id)}
                />
              )}
            </For>
          </Show>
        </div>
      </div>
    </Show>
  );
}

function BackgroundServiceRow(props: {
  process: BackgroundProcess;
  sessionID: string;
  onInspect: () => void;
}) {
  // oxlint-disable-next-line no-unassigned-vars
  let row: HTMLButtonElement | undefined;
  const title = createActiveCommandTitle(
    () => ({ command: props.process.command, sessionID: props.sessionID }),
    () => row
  );
  const label = () => title() ?? props.process.command;
  return (
    <div role="listitem">
      <button
        ref={row}
        type="button"
        class="chat-queue-item chat-background-service"
        aria-label={`Inspect background service: ${label()}`}
        title={props.process.command}
        onClick={props.onInspect}
      >
        <span class="chat-queue-body">
          <span class="chat-background-service-icon" aria-hidden="true">
            <UiIcon source={terminalIcon} width={12} height={12} />
          </span>
          <span class="chat-queue-label">{label()}</span>
        </span>
        <span class="chat-background-service-status">Running</span>
      </button>
    </div>
  );
}
