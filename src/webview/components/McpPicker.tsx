import keyIcon from 'iconoir/icons/key.svg';
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js';
import { Portal } from '@solidjs/web';
import { ariaBoolean } from '../lib/aria';
import type { McpStatus } from '../../shared/protocol';
import { postMessage } from '../lib/bridge';
import { client } from '../lib/client';
import { modalFocus } from '../lib/modal-focus';
import {
  getSelectedMcpsForSession,
  getVisibleMcpNames,
  setShowMcpSettings,
  setMcpStatus,
  state,
} from '../lib/state';
import {
  alignPopupToBoundary,
  clampPopupToViewport,
  observePopupViewport,
} from '../lib/popup-position';
import {
  checkIcon,
  checkCircleIcon,
  lockIcon,
  openNewWindowIcon,
  refreshIcon,
  searchIcon,
  xmarkIcon,
} from '../lib/ui-icons';
import { ProviderDialogHeader } from './ProviderDialogHeader';
import { ServiceDots } from './ServiceStatus';
import { McpErrorHint } from './McpErrorHint';
import { Notice } from './Notice';
import { UiIcon } from './UiIcon';

function statusLabel(status: McpStatus['status']) {
  if (status === 'needs_auth') return 'Sign in required';
  if (status === 'needs_client_registration') return 'Setup required';
  return status.replaceAll('_', ' ');
}

export function McpPicker(props: {
  sessionId: string | null;
  onChange: (names: string[]) => void;
  onClose: () => void;
  popoverRef?: (el: HTMLDivElement) => void;
  /** Right-aligns the popup to this element, like the provider limits popup. */
  boundaryRef?: HTMLElement;
  initialQuery?: string;
  authDialogRef?: (el: HTMLDivElement | undefined) => void;
}) {
  let menuRef: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;

  // Initial search text only; the user edits it from here.
  const [query, setQuery] = createSignal(untrack(() => props.initialQuery ?? ''));
  const [focusIndex, setFocusIndex] = createSignal(0);
  const [authServer, setAuthServer] = createSignal<{
    name: string;
    status: McpStatus;
    switchingAccount?: boolean;
  } | null>(null);
  const [accountAction, setAccountAction] = createSignal<'sign-out' | 'switch' | null>(null);
  const [accountError, setAccountError] = createSignal('');
  const [accountMessage, setAccountMessage] = createSignal('');
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  const normalizedQuery = () => query().trim().toLocaleLowerCase();

  const allItems = createMemo(() =>
    getVisibleMcpNames()
      .map((name) => ({
        name,
        status: state.mcpStatus[name]?.status ?? 'disabled',
        error: state.mcpStatus[name]?.error,
        oauth: state.mcpDefaults?.oauthServers?.includes(name) === true,
      }))
      .toSorted((a, b) => a.name.localeCompare(b.name))
  );

  const filteredItems = createMemo(() => {
    const search = normalizedQuery();
    if (!search) return allItems();
    return allItems().filter(
      (item) =>
        item.name.toLocaleLowerCase().includes(search) ||
        item.status.toLocaleLowerCase().replaceAll('_', ' ').includes(search) ||
        statusLabel(item.status).toLocaleLowerCase().includes(search)
    );
  });

  const selectedNames = createMemo(() => new Set(getSelectedMcpsForSession(props.sessionId) || []));
  const showSearch = () => allItems().length > 8 || !!props.initialQuery;

  createEffect(
    () => filteredItems().length,
    (count) => {
      setFocusIndex((current) => Math.max(0, Math.min(current, count - 1)));
    }
  );

  function toggle(name: string) {
    const next = new Set(selectedNames());
    if (next.has(name)) next.delete(name);
    else next.add(name);
    props.onChange([...next]);
  }

  function activate(item: ReturnType<typeof allItems>[number]) {
    toggle(item.name);
  }

  function authenticate(item: ReturnType<typeof allItems>[number]) {
    if (accountAction()) return;
    if (!selectedNames().has(item.name)) {
      props.onChange([...selectedNames(), item.name]);
    }
    setAuthServer({ name: item.name, status: { status: item.status, error: item.error } });
  }

  async function changeAccount(name: string, action: 'sign-out' | 'switch') {
    if (accountAction()) return;
    setAccountAction(action);
    setAccountError('');
    setAccountMessage('');
    let credentialsRemoved = false;
    try {
      await client.mcp.disconnect(name);
      if (disposed) return;
      await client.mcp.removeAuth(name);
      credentialsRemoved = true;
      if (disposed) return;
      const statuses = await client.mcp.status();
      if (disposed) return;
      setMcpStatus(statuses);
      if (statuses[name]?.status === 'connected')
        throw new Error('The MCP server is still connected. Refresh its status and try again.');
      if (action === 'switch') {
        setAuthServer({
          name,
          status: statuses[name] ?? { status: 'needs_auth' },
          switchingAccount: true,
        });
      } else {
        setAccountMessage(`Signed out of ${name}. Stored MCP credentials were removed.`);
        menuRef?.focus();
      }
    } catch (error) {
      if (disposed) return;
      const message = error instanceof Error ? error.message : String(error);
      setAccountError(
        credentialsRemoved
          ? `Credentials for ${name} were removed, but the account change could not be completed: ${message}`
          : `Could not ${action === 'switch' ? 'switch accounts for' : 'sign out of'} ${name}: ${message}`
      );
      if (!credentialsRemoved) {
        try {
          const statuses = await client.mcp.status();
          if (!disposed) setMcpStatus(statuses);
        } catch (refreshError) {
          if (!disposed)
            setAccountError(
              (previous) =>
                `${previous}. Status refresh failed: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`
            );
        }
      }
    } finally {
      if (!disposed) {
        setAccountAction(null);
        if (!authServer() && !menuRef?.contains(document.activeElement)) menuRef?.focus();
      }
    }
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      props.onClose();
      return;
    }
    if (e.target instanceof Element && e.target.closest('.mcp-picker-manage, .mcp-picker-controls'))
      return;
    const items = filteredItems();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setFocusIndex((cur) => {
        const next = cur + (e.key === 'ArrowDown' ? 1 : -1);
        if (next < 0) return items.length - 1;
        if (next >= items.length) return 0;
        return next;
      });
      queueMicrotask(() => {
        menuRef
          ?.querySelector('.dropdown-item.keyboard-focus')
          ?.scrollIntoView({ block: 'nearest' });
      });
      return;
    }

    if (e.key === ' ' && e.target === searchInputRef) return;

    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (accountAction()) return;
      const item = items[focusIndex()];
      if (item) activate(item);
      return;
    }
  }

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    // Best effort: the settings screen falls back to its own load if this fails.
    void import('./McpSettingsPanel').catch(() => undefined);

    const reposition = () => {
      if (!menuRef) return;
      if (props.boundaryRef) alignPopupToBoundary(menuRef, props.boundaryRef, 'right');
      clampPopupToViewport(menuRef);
    };

    if (showSearch()) searchInputRef?.focus();
    else menuRef?.focus();

    if (menuRef) cleanups.push(observePopupViewport(menuRef, reposition));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  return (
    <>
      <div
        ref={(el) => {
          menuRef = el;
          props.popoverRef?.(el);
        }}
        class="dropdown-menu mcp-picker-menu"
        tabindex={-1}
        onKeyDown={handleKeyDown}
        onClick={(e) => e.stopPropagation()}
        style={{ outline: 'none' }}
      >
        <div class="dropdown-header mcp-picker-header">
          <span>MCPs</span>
          <button
            type="button"
            class="permission-mode-learn-more mcp-picker-manage"
            onClick={() => {
              setShowMcpSettings(true);
              props.onClose();
            }}
          >
            Manage
          </button>
        </div>

        <Show when={showSearch()}>
          <div class="dropdown-search model-picker-search">
            <UiIcon
              source={searchIcon}
              class="dropdown-search-icon"
              width={12}
              height={12}
              aria-hidden="true"
            />
            <input
              ref={(el) => {
                searchInputRef = el;
              }}
              type="text"
              class="dropdown-search-input"
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              placeholder="Search MCPs"
              aria-label="Search MCPs"
              spellcheck={false}
            />
            <Show when={query().length > 0}>
              <button
                type="button"
                class="dropdown-search-clear"
                onClick={() => {
                  setQuery('');
                  searchInputRef?.focus();
                }}
                aria-label="Clear search"
                tabindex={-1}
              >
                <UiIcon source={xmarkIcon} width={11} height={11} />
              </button>
            </Show>
          </div>
        </Show>

        <div class="model-picker-list mcp-picker-list overflow-y-auto py-1">
          <Show
            when={allItems().length > 0}
            fallback={
              <div class="px-3 py-4 text-center text-[11px] text-vscode-muted">No MCPs found</div>
            }
          >
            <Show
              when={filteredItems().length > 0}
              fallback={
                <div class="px-3 py-4 text-center text-[11px] text-vscode-muted">
                  No matching MCPs
                </div>
              }
            >
              <For each={filteredItems()}>
                {(item, index) => (
                  <div class="mcp-picker-server">
                    <div
                      class={`mcp-picker-server-line ${focusIndex() === index() ? 'keyboard-focus' : ''}`}
                      onMouseEnter={() => setFocusIndex(index())}
                      onClick={() => {
                        if (!accountAction()) activate(item);
                      }}
                    >
                      <button
                        class={`dropdown-item mcp-picker-item ${selectedNames().has(item.name) ? 'selected' : ''} ${focusIndex() === index() ? 'keyboard-focus' : ''}`}
                        aria-pressed={ariaBoolean(selectedNames().has(item.name))}
                        aria-label={
                          item.status === 'needs_auth'
                            ? item.name
                            : [item.name, statusLabel(item.status), item.error]
                                .filter(Boolean)
                                .join(' ')
                        }
                        disabled={accountAction() !== null}
                        onClick={(event) => {
                          event.stopPropagation();
                          activate(item);
                        }}
                      >
                        <span class="mcp-picker-row">
                          <span class="mcp-picker-checkbox" aria-hidden="true">
                            <Show when={selectedNames().has(item.name)}>
                              <UiIcon
                                source={checkIcon}
                                class="h-2.5 w-2.5"
                                width={10}
                                height={10}
                              />
                            </Show>
                          </span>
                          <span class="dropdown-name-wrap">
                            <span class="dropdown-name">{item.name}</span>
                          </span>
                        </span>
                      </button>
                      <div class="dropdown-meta mcp-picker-controls">
                        <Show when={item.status !== 'needs_auth' && item.error}>
                          {(error) => (
                            <McpErrorHint
                              message={error()}
                              tone={
                                item.status === 'needs_client_registration' ? 'warning' : 'error'
                              }
                            />
                          )}
                        </Show>
                        <Show
                          when={
                            item.status === 'needs_auth' ||
                            item.status === 'needs_client_registration'
                          }
                        >
                          <button
                            type="button"
                            class="mcp-picker-action mcp-picker-account-action"
                            aria-label={`${item.status === 'needs_auth' ? 'Sign in to' : 'Configure OAuth for'} ${item.name}`}
                            disabled={accountAction() !== null}
                            onClick={(event) => {
                              event.stopPropagation();
                              authenticate(item);
                            }}
                          >
                            {item.status === 'needs_auth' ? 'Sign in' : 'Configure OAuth'}
                          </button>
                        </Show>
                        <Show when={item.status === 'connected' && item.oauth}>
                          <div class="mcp-picker-account-actions">
                            <button
                              type="button"
                              class="mcp-picker-account-action"
                              aria-label={`Switch account for ${item.name}`}
                              title="Clear the MCP login for all sessions using this connection and sign in again. Browser login is unchanged."
                              disabled={accountAction() !== null}
                              onClick={(event) => {
                                event.stopPropagation();
                                void changeAccount(item.name, 'switch');
                              }}
                            >
                              Switch account
                            </button>
                            <button
                              type="button"
                              class="mcp-picker-account-action"
                              aria-label={`Sign out of ${item.name}`}
                              title="Remove stored MCP credentials for all sessions using this connection. Browser login is unchanged."
                              disabled={accountAction() !== null}
                              onClick={(event) => {
                                event.stopPropagation();
                                void changeAccount(item.name, 'sign-out');
                              }}
                            >
                              Sign out
                            </button>
                          </div>
                        </Show>
                        <Show when={item.status !== 'needs_auth'}>
                          <span
                            class={`mcp-status-tag status-${item.status}`}
                            title={item.status === 'connected' ? 'Connected' : undefined}
                          >
                            <span
                              class={item.status === 'connected' ? 'sr-only' : 'mcp-status-label'}
                            >
                              {statusLabel(item.status)}
                            </span>
                            <span class="mcp-status-dot" aria-hidden="true" />
                          </span>
                        </Show>
                      </div>
                    </div>
                  </div>
                )}
              </For>
            </Show>
          </Show>
        </div>
        <Show when={accountAction()}>
          <div class="mcp-picker-feedback" role="status">
            {accountAction() === 'switch' ? 'Switching account...' : 'Signing out...'}
          </div>
        </Show>
        <Show when={accountMessage()}>
          <div class="mcp-picker-feedback" role="status">
            {accountMessage()}
          </div>
        </Show>
        <Show when={accountError()}>
          <div class="mcp-picker-feedback mcp-picker-feedback-error" role="alert">
            {accountError()}
          </div>
        </Show>
      </div>
      <Show when={authServer()}>
        {(server) => (
          <McpAuthDialog
            server={server()}
            onClose={() => {
              setAuthServer(null);
              menuRef?.focus();
            }}
            dialogRef={props.authDialogRef}
          />
        )}
      </Show>
    </>
  );
}

function McpAuthDialog(props: {
  server: { name: string; status: McpStatus; switchingAccount?: boolean };
  onClose: () => void;
  dialogRef?: (el: HTMLDivElement | undefined) => void;
}) {
  const needsConfiguration = () => currentStatus().status === 'needs_client_registration';
  const [authorizationUrl, setAuthorizationUrl] = createSignal('');
  const [attemptID, setAttemptID] = createSignal('');
  const [canPasteRedirect, setCanPasteRedirect] = createSignal(false);
  const [authorizationCode, setAuthorizationCode] = createSignal('');
  let codeExpanded = false;
  // Initial state only: the effect below follows live status updates for this server.
  const [currentStatus, setCurrentStatus] = createSignal<McpStatus>(
    untrack(() => props.server.status)
  );
  const [isSubmitting, publishSubmitting] = createSignal(false);
  let submitting = false;
  const setIsSubmitting = (value: boolean) => {
    submitting = value;
    publishSubmitting(value);
  };
  const [errorMessage, setErrorMessage] = createSignal('');
  const [statusError, setStatusError] = createSignal('');
  const [resetRequested, setResetRequested] = createSignal(false);
  const isConnected = () => currentStatus().status === 'connected';
  const confirmingReset = () => resetRequested() && !needsConfiguration() && !isConnected();
  let resetTrigger: HTMLButtonElement | undefined;
  function cancelReset() {
    setResetRequested(false);
    queueMicrotask(() => resetTrigger?.focus());
  }
  const authError = () => (isConnected() ? '' : errorMessage() || statusError());
  const waitingForAuthorization = createMemo(
    () => !!authorizationUrl() && !isSubmitting() && !needsConfiguration() && !isConnected()
  );
  let disposed = false;

  createEffect(
    () => {
      const status = state.mcpStatus[props.server.name];
      return status ? { status: status.status, error: status.error } : null;
    },
    (status) => {
      if (status) {
        setCurrentStatus({ status: status.status, error: status.error });
        if (status.status === 'connected' || status.status === 'needs_client_registration')
          setResetRequested(false);
      }
    }
  );

  createEffect(waitingForAuthorization, (waiting) => {
    const cleanups: Array<() => void> = [];

    if (!waiting)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    const deadline = Date.now() + 5 * 60_000;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const checkStatus = async () => {
      try {
        await refreshStatus(() => !cancelled && !disposed);
        if (cancelled) return;
        setStatusError('');
      } catch (error) {
        if (cancelled) return;
        setStatusError(error instanceof Error ? error.message : String(error));
      }
      if (cancelled) return;
      if (Date.now() >= deadline) {
        setStatusError(
          'Still waiting for sign-in. Use Refresh after completing it in your browser.'
        );
        return;
      }
      timer = setTimeout(() => void checkStatus(), 1_000);
    };
    timer = setTimeout(() => void checkStatus(), 1_000);
    cleanups.push(() => {
      cancelled = true;
      clearTimeout(timer);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  onCleanup(() => {
    disposed = true;
    props.dialogRef?.(undefined);
  });

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (confirmingReset()) {
        cancelReset();
        return;
      }
      props.onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    cleanups.push(() => document.removeEventListener('keydown', onKeyDown));
    if (!needsConfiguration() && !isConnected()) void startAuth();

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  async function refreshStatus(isCurrent: () => boolean = () => !disposed) {
    const statuses = await client.mcp.status();
    if (!isCurrent()) return;
    setMcpStatus(statuses);
    const status = statuses[props.server.name];
    if (status) setCurrentStatus(status);
    return status;
  }

  async function startAuth() {
    setIsSubmitting(true);
    setCanPasteRedirect(false);
    setErrorMessage('');
    setStatusError('');
    try {
      // OpenCode reconnects a server after sign-in only when it is not disabled, and a
      // connect without credentials ends in needs_auth without starting a login.
      if (currentStatus().status === 'disabled') {
        await client.mcp.connect(props.server.name).catch(() => undefined);
        if (disposed) return;
        await refreshStatus().catch(() => undefined);
        if (disposed || isConnected()) return;
      }
      const authorization = await client.mcp.startAuth(props.server.name);
      if (disposed) return;
      const url = new URL(authorization.authorizationUrl);
      if (url.protocol !== 'https:') {
        throw new Error(
          'OpenCode returned an unsafe MCP authorization URL. Only HTTPS is allowed.'
        );
      }
      setAuthorizationUrl(url.href);
      setAttemptID(authorization.oauthState);
      setCanPasteRedirect(authorization.paste === true);
      postMessage({ type: 'vscode/open-external', payload: { url: url.href } });
    } catch (error) {
      if (!disposed) setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (!disposed) setIsSubmitting(false);
    }
  }

  async function submitCode() {
    const code = authorizationCode().trim();
    if (submitting || !code) return;
    setIsSubmitting(true);
    setErrorMessage('');
    try {
      const status = await client.mcp.completeAuth(props.server.name, code, attemptID());
      if (disposed) return;
      setCurrentStatus(status);
      await refreshStatus();
    } catch (error) {
      if (!disposed) setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (!disposed) setIsSubmitting(false);
    }
  }

  async function checkAuthorizationStatus() {
    setIsSubmitting(true);
    setErrorMessage('');
    setStatusError('');
    try {
      await refreshStatus();
    } catch (error) {
      if (!disposed) setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (!disposed) setIsSubmitting(false);
    }
  }

  async function removeAndRestart() {
    if (submitting || !confirmingReset()) return;
    setResetRequested(false);
    setIsSubmitting(true);
    setErrorMessage('');
    try {
      await client.mcp.removeAuth(props.server.name);
      if (disposed) return;
      setAuthorizationCode('');
      setAuthorizationUrl('');
      setAttemptID('');
      await refreshStatus();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
      setIsSubmitting(false);
      return;
    }
    if (disposed) return;
    setIsSubmitting(false);
    await startAuth();
  }

  async function refreshConfigurationStatus() {
    setIsSubmitting(true);
    setErrorMessage('');
    try {
      const status = await refreshStatus();
      if (status?.status === 'needs_auth') {
        setIsSubmitting(false);
        await startAuth();
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Portal>
      <div
        class="provider-connect-overlay"
        ref={(element) => props.dialogRef?.(element)}
        onClick={(event) => event.stopPropagation()}
      >
        <div
          ref={modalFocus()}
          class="provider-connect-dialog service-dialog mcp-auth-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="mcp-auth-title"
        >
          <ProviderDialogHeader
            id="mcp-auth-title"
            title={
              confirmingReset()
                ? 'Reset sign-in?'
                : needsConfiguration()
                  ? 'Configure MCP OAuth'
                  : 'Authorize MCP server'
            }
            provider={props.server.name}
            icon={needsConfiguration() ? keyIcon : isConnected() ? checkCircleIcon : lockIcon}
            tone={
              confirmingReset()
                ? 'error'
                : needsConfiguration()
                  ? 'warning'
                  : isConnected()
                    ? 'success'
                    : 'waiting'
            }
            onClose={() => (confirmingReset() ? cancelReset() : props.onClose())}
          />
          <div class="provider-connect-body">
            <Show
              when={!needsConfiguration()}
              fallback={
                <div class="provider-connect-form">
                  <p>
                    {currentStatus().error ||
                      'This server needs a registered OAuth client before you can sign in.'}
                  </p>
                  <ol class="mcp-auth-steps">
                    <li>
                      <span>
                        Add a client ID for <strong>{props.server.name}</strong> in your OpenCode
                        MCP configuration.
                      </span>
                    </li>
                    <li>Save the configuration, then refresh the server status here.</li>
                  </ol>
                  <Show when={authError()}>
                    <Notice tone="error" message={authError()!} />
                  </Show>
                  <div class="provider-connect-actions service-form-actions">
                    <button
                      type="button"
                      class="provider-connect-primary"
                      disabled={isSubmitting()}
                      onClick={() => void refreshConfigurationStatus()}
                    >
                      <UiIcon source={refreshIcon} width={16} />
                      {isSubmitting() ? 'Refreshing...' : 'Refresh status'}
                    </button>
                  </div>
                </div>
              }
            >
              <Show
                when={!isConnected()}
                fallback={
                  <div class="provider-connect-form">
                    <div class="provider-connect-oauth-title">Authorization successful</div>
                    <div class="provider-connect-intro" aria-live="polite">
                      {props.server.name} is connected.
                    </div>
                    <div class="provider-connect-actions">
                      <button
                        type="button"
                        class="provider-connect-primary"
                        onClick={props.onClose}
                      >
                        Done
                      </button>
                    </div>
                  </div>
                }
              >
                <Show
                  when={!confirmingReset()}
                  fallback={
                    <div class="provider-connect-form">
                      <p>
                        Varro will remove the saved credentials for{' '}
                        <strong>{props.server.name}</strong> and start a new sign-in in your
                        browser.
                      </p>
                      <div class="provider-connect-actions service-form-actions">
                        <button
                          type="button"
                          ref={(el) => queueMicrotask(() => el.focus())}
                          class="provider-connect-secondary"
                          onClick={cancelReset}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          class="provider-connect-danger"
                          disabled={isSubmitting()}
                          onClick={() => void removeAndRestart()}
                        >
                          Remove credentials
                        </button>
                      </div>
                    </div>
                  }
                >
                  <form
                    class="provider-connect-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void submitCode();
                    }}
                  >
                    <div>
                      <div class="provider-connect-oauth-title">Finish in your browser</div>
                      <div class="provider-connect-oauth-copy">
                        This dialog updates automatically when the server connects.
                      </div>
                    </div>
                    <div class="mcp-auth-status">
                      <Show when={waitingForAuthorization() || isSubmitting()}>
                        <ServiceDots compact />
                      </Show>
                      <span aria-live="polite">
                        {isSubmitting()
                          ? 'Working...'
                          : waitingForAuthorization() && currentStatus().status === 'needs_auth'
                            ? 'Waiting for sign-in'
                            : statusLabel(currentStatus().status)}
                      </span>
                      <button
                        type="button"
                        class="provider-connect-secondary"
                        disabled={isSubmitting()}
                        onClick={() => void checkAuthorizationStatus()}
                      >
                        <UiIcon source={refreshIcon} width={14} />
                        Refresh
                      </button>
                    </div>
                    <Show when={authorizationUrl()}>
                      <button
                        type="button"
                        class="provider-connect-primary"
                        onClick={() =>
                          postMessage({
                            type: 'vscode/open-external',
                            payload: { url: authorizationUrl() },
                          })
                        }
                      >
                        <UiIcon source={openNewWindowIcon} width={16} />
                        Reopen authorization page
                      </button>
                    </Show>
                    <Show when={props.server.switchingAccount}>
                      <div class="provider-connect-intro">
                        Choose the other account or customer tenant in your browser. If the previous
                        account is reused, switch accounts or sign out on the provider's website
                        first. Removing MCP credentials does not sign you out of that website. This
                        changes the MCP login for all sessions using this connection.
                      </div>
                    </Show>
                    <Show when={authError()}>
                      <Notice tone="error" message={authError()!} />
                    </Show>
                    <div class="mcp-auth-options">
                      <details
                        class="provider-connect-disclosure"
                        open={canPasteRedirect() || codeExpanded}
                        onToggle={(event) => (codeExpanded = event.currentTarget.open)}
                      >
                        <summary>
                          {canPasteRedirect() ? 'Paste redirect URL' : 'Use a code'}
                        </summary>
                        <div class="provider-connect-disclosure-body">
                          <Show when={canPasteRedirect()}>
                            <div id="mcp-auth-redirect-help" class="provider-connect-intro">
                              If your browser cannot reach this machine, paste the full URL it
                              redirected to.
                            </div>
                          </Show>
                          <label class="provider-connect-field">
                            <span class="sr-only">
                              {canPasteRedirect() ? 'Browser redirect URL' : 'Authorization code'}
                            </span>
                            <div class="provider-connect-inline">
                              <input
                                class="provider-connect-input"
                                value={authorizationCode()}
                                onInput={(event) => setAuthorizationCode(event.currentTarget.value)}
                                autocomplete="off"
                                spellcheck={false}
                                placeholder={
                                  canPasteRedirect()
                                    ? 'http://127.0.0.1:.../callback?code=...'
                                    : 'Authorization code'
                                }
                                aria-describedby={
                                  canPasteRedirect() ? 'mcp-auth-redirect-help' : undefined
                                }
                              />
                              <button
                                type="submit"
                                class="provider-connect-primary"
                                disabled={isSubmitting() || !authorizationCode().trim()}
                              >
                                {isSubmitting() ? 'Working...' : 'Submit'}
                              </button>
                            </div>
                          </label>
                        </div>
                      </details>
                      <button
                        type="button"
                        ref={(el) => (resetTrigger = el)}
                        disabled={isSubmitting()}
                        onClick={() => setResetRequested(true)}
                      >
                        Reset sign-in
                      </button>
                    </div>
                  </form>
                </Show>
              </Show>
            </Show>
          </div>
        </div>
      </div>
    </Portal>
  );
}
