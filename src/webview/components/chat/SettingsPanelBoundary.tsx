import { Errored, Show, createEffect, createMemo } from 'solid-js';
import { type JSX } from '@solidjs/web';
import { postMessage } from '../../lib/bridge';
import { logError } from '../../lib/log';
import { statusIcons } from '../../lib/status-icons';
import { ServiceAction, ServiceDetails, ServiceHeading } from '../ServiceStatus';

export function SettingsPanelBoundary(props: {
  name: string;
  panelClass: string;
  onClose: () => void;
  children: JSX.Element;
}) {
  return (
    <Errored
      fallback={
        // oxlint-disable-next-line react/no-unstable-nested-components -- Solid Errored owns this fallback callback; it is not a React component type.
        (source) => {
          const error = createMemo(() => {
            const value = source();
            return value instanceof Error ? value : new Error(String(value));
          });
          createEffect(error, (value) => logError(`settings-panel:${props.name}`, value));
          const importFailed = createMemo(() =>
            /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS/i.test(
              error().message
            )
          );
          return (
            <section class={props.panelClass} aria-label={props.name}>
              <div class="server-status-surface" role="alert">
                <div class="server-status-content">
                  <ServiceHeading
                    icon={statusIcons.warningCircle}
                    tone="warning"
                    title={`${props.name} could not load`}
                    description={
                      importFailed()
                        ? 'A required sidebar file is unavailable. This can happen after Varro is updated or reinstalled. Reload the sidebar to load the current files.'
                        : 'This panel ran into a problem. Reload the sidebar to try again, or return to chat without reloading.'
                    }
                  />
                  <Show when={!importFailed()}>
                    <ServiceDetails label="Error details" message={error().message} />
                  </Show>
                  <div class="settings-panel-error-actions">
                    <ServiceAction onClick={() => postMessage({ type: 'webview/reload' })}>
                      Reload sidebar
                    </ServiceAction>
                    <ServiceAction variant="secondary" onClick={props.onClose}>
                      Back to chat
                    </ServiceAction>
                  </div>
                </div>
              </div>
            </section>
          );
        }
      }
    >
      {props.children}
    </Errored>
  );
}
