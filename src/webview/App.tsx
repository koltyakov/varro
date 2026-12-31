import {
  Errored,
  Show,
  createEffect,
  createMemo,
  onCleanup,
  onSettled,
  type Accessor,
} from 'solid-js';
import { useOpenCode } from './hooks/useOpenCode';
import { createOpenCodeRuntime, installOpenCodeRuntime } from './hooks/runtime/useOpenCode.runtime';
import { connectionInitialized, defaultAppState } from './lib/state';
import { Chat } from './components/Chat';
import { ServerStatus } from './components/ServerStatus';
import { SessionActionFeedback } from './components/chat/SessionActionFeedback';
import { RestartBlocked } from './components/RestartBlocked';
import { ralphRunner } from './components/ralph/ralph-runner';
import { compactSlowRequests, NO_CONNECTION_REPORT } from '../shared/connection-notices';
import { SlowRequestsNotice, TransportNoticeOverlay } from './components/chat/TransportNotice';
import { cleanupBridge, postMessage } from './lib/bridge';
import { createSlowApiRequests, reportConnection } from './lib/connection-report';
import { logError } from './lib/log';
import { asRecord, getString, isString } from './lib/runtime-values';
import { readWebviewInstanceContext } from './lib/state-stored-values';
import { ralphStore } from './lib/stores/ralph-store';
import { routingStore } from './lib/stores/routing-store';
import { observeSurfaceContrast } from './lib/theme';
import { statusIcons } from './lib/status-icons';
import { wifiIcon } from './lib/ui-icons';
import { ServiceAction, ServiceHeading, ServiceLoading } from './components/ServiceStatus';
import { RalphForm } from './components/ralph/RalphForm';

function renderAppError(error: Accessor<unknown>) {
  return <AppErrorFallback error={error} />;
}

export function AppRoot() {
  onCleanup(cleanupBridge);
  return (
    <Errored fallback={renderAppError}>
      <InitializedApp />
    </Errored>
  );
}

function InitializedApp() {
  const restoreOpenCodeRuntime = installOpenCodeRuntime(createOpenCodeRuntime());
  onCleanup(restoreOpenCodeRuntime);

  return <App />;
}

const showChat = () =>
  defaultAppState.state.serverStatus.state === 'running' ||
  defaultAppState.state.serverReconnecting;

const isRestoringWorkspace = () =>
  defaultAppState.state.serverStatus.state === 'running' &&
  !defaultAppState.state.serverReconnecting &&
  !connectionInitialized();

const isReconnecting = () => defaultAppState.state.serverReconnecting && !connectionInitialized();

function AppErrorFallback(props: { error: Accessor<unknown> }) {
  const error = createMemo(() => {
    const value = props.error();
    return value instanceof Error ? value : new Error('Unknown error', { cause: value });
  });
  createEffect(error, (err) => {
    logError('app:error-boundary', describeError(err));
  });
  return <ErrorFallback err={error()} />;
}

function describeError(err: Error): string {
  const detail = err.stack || err.message || err.name;
  return hasWrappedCause(err) && err.cause !== err
    ? `${detail}\nCause: ${describeThrownValue(err.cause)}`
    : detail;
}

function describeThrownValue<T>(err: T): string {
  if (err instanceof Error) return err.stack || err.message || err.name;
  if (isString(err)) return err;
  const record = asRecord(err);
  const name = getString(record?.name);
  const message = getString(record?.message);
  const stack = getString(record?.stack);
  if (stack) return stack;
  if (name || message) return name && message ? `${name}: ${message}` : name || message;
  try {
    const serialized = JSON.stringify(err) ?? String(err);
    return serialized === '{}' ? Object.prototype.toString.call(err) : serialized;
  } catch {
    return String(err);
  }
}

function getErrorMessage(err: Error): string {
  if (hasWrappedCause(err) && err.cause !== err) return describeThrownValue(err.cause);
  return err.message || err.name;
}

function hasWrappedCause(err: Error): err is Error & { cause: unknown } {
  return err.message === 'Unknown error' && 'cause' in err;
}

export function App() {
  // The startup catalog marks providers as seen before Chat mounts.
  const firstConnection = !routingStore.hadConnectedProviders();
  useOpenCode();

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    ralphRunner.reattachAll();
    postMessage({ type: 'promptCache/sync' });
    const stopObservingSurfaceContrast = observeSurfaceContrast();
    cleanups.push(stopObservingSurfaceContrast);

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <div class="relative flex h-full min-h-0 flex-col bg-vscode-sidebar text-vscode-fg">
      <Show when={!isRestoringWorkspace()} fallback={<WorkspaceLoading />}>
        <Show
          when={defaultAppState.state.restartBlocked}
          fallback={
            <Show when={showChat()} fallback={<ServerStatus />}>
              <div class="contents" inert={isReconnecting()}>
                <Chat firstConnection={firstConnection} />
              </div>
            </Show>
          }
        >
          <RestartBlocked />
        </Show>
      </Show>
      <Show when={ralphStore.showRalphForm()}>
        <RalphForm />
      </Show>
      <SessionActionFeedback
        error={defaultAppState.error}
        errorRetry={defaultAppState.errorRetry}
        onDismissError={() => defaultAppState.setError(null)}
        status={() =>
          isReconnecting() && defaultAppState.startupWaitingForPlugins()
            ? { message: 'Waiting for OpenCode plugins to activate', icon: statusIcons.clock }
            : isReconnecting()
              ? { message: 'Reconnecting to server', icon: wifiIcon, tone: 'warning' }
              : null
        }
      />
    </div>
  );
}

/** A chat tab waits here for its saved messages, before Chat can report slow requests itself. */
function LoadingChatTabNotice() {
  const requests = createSlowApiRequests();
  const canShow = () => {
    const { shownInSidebar, dismissed } = defaultAppState.state.connectionNotices;
    return !shownInSidebar && !dismissed.includes('slow');
  };
  createEffect(
    () => ({
      canShow: true,
      reconnecting: false,
      slowRequests: compactSlowRequests(requests()),
    }),
    reportConnection
  );
  onCleanup(() => reportConnection(NO_CONNECTION_REPORT));
  return (
    <TransportNoticeOverlay inChatColumn={false}>
      <Show when={canShow() && requests().length > 0}>
        <SlowRequestsNotice requests={requests()} />
      </Show>
    </TransportNoticeOverlay>
  );
}

function WorkspaceLoading() {
  const isChatTab = readWebviewInstanceContext()?.surface === 'editor';
  return (
    <>
      <Show when={isChatTab}>
        <LoadingChatTabNotice />
      </Show>
      <div class="server-status-surface is-loading">
        <ServiceLoading ariaLabel="Loading workspace">
          <Show when={defaultAppState.startupWaitingForPlugins()}>
            <div class="server-status-content">
              <ServiceHeading
                icon={statusIcons.clock}
                title="Waiting for OpenCode plugins to activate"
                description={
                  defaultAppState.startupAddonWarning() ??
                  'OpenCode has not identified which addon is delaying activation. Check its server log for details.'
                }
              />
            </div>
          </Show>
        </ServiceLoading>
      </div>
    </>
  );
}

function ErrorFallback(props: { err: Error }) {
  return (
    <div class="server-status-surface h-full">
      <div class="server-status-content">
        <ServiceHeading
          icon={statusIcons.warningCircle}
          tone="error"
          title="Something went wrong"
          description={getErrorMessage(props.err)}
        />
        <ServiceAction onClick={() => postMessage({ type: 'webview/reload' })}>
          Reload sidebar
        </ServiceAction>
      </div>
    </div>
  );
}
