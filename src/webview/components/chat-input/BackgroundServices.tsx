import { For, Show } from 'solid-js';
import type { BackgroundProcess } from '../../../shared/background-process';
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
                <div role="listitem">
                  <button
                    type="button"
                    class="chat-queue-item chat-background-service"
                    aria-label={`Inspect background service: ${process.command}`}
                    title={process.command}
                    onClick={() => inspect(process.id)}
                  >
                    <span class="chat-queue-body">
                      <span class="chat-background-service-icon" aria-hidden="true">
                        <UiIcon source={terminalIcon} width={12} height={12} />
                      </span>
                      <span class="chat-queue-label">{process.command}</span>
                    </span>
                    <span class="chat-background-service-status">Running</span>
                  </button>
                </div>
              )}
            </For>
          </Show>
        </div>
      </div>
    </Show>
  );
}
