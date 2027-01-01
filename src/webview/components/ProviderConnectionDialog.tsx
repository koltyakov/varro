import { ariaBoolean } from '../lib/aria';
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  untrack,
} from 'solid-js';
import { Portal } from '@solidjs/web';
import type {
  ProviderAuthMethod,
  ProviderAuthAuthorization,
  ProviderAuthPromptSelect,
  ProviderAuthPromptText,
} from '../../shared/opencode-types';
import type { Provider } from '../types';
import { supportsTerminals } from '../host/extensions';
import { postMessage } from '../lib/bridge';
import { client } from '../lib/client';
import { codexLoginWarningDismissal } from '../lib/codex-login-warning';
import { modalFocus } from '../lib/modal-focus';
import {
  providerRequiresReconnection,
  resolveProviderAuthFailure,
} from '../lib/provider-connection-state';
import { openProviderSetup } from '../lib/provider-setup';
import { state } from '../lib/state';
import {
  arrowLeftIcon,
  checkIcon,
  lockIcon,
  navArrowDownIcon,
  terminalIcon,
} from '../lib/ui-icons';
import { CopyIconButton } from './CopyIconButton';
import type { ConnectionChoice } from './ConnectionSetup';
import { SetupLink, SetupStep } from './OpenCodeSetup';
import { ProviderDialogHeader } from './ProviderDialogHeader';
import { ServiceAction, ServiceActivity, ServiceHeading } from './ServiceStatus';
import { Notice } from './Notice';
import { UiIcon } from './UiIcon';

export function ProviderConnectionDialog(props: {
  catalogProviders: Provider[];
  providerLoadError: string;
  isLoadingProviders: boolean;
  initialProviderID?: string | null;
  initialMethodID?: string;
  lockProvider?: boolean;
  reauthentication?: boolean;
  setup?: ConnectionChoice;
  onConnected?: () => void;
  onRetry?: () => void;
  onClose: () => void;
}) {
  // Initial selection only; the user edits it from here.
  const [providerID, setProviderID] = createSignal<string | null>(
    untrack(() => (props.lockProvider ? props.initialProviderID?.trim() || null : null))
  );
  const [providerQuery, setProviderQuery] = createSignal('');
  const [activeProviderIndex, setActiveProviderIndex] = createSignal(0);
  const [methodIndex, setMethodIndex] = createSignal<number | null>(null);
  const [inputs, setInputs] = createSignal<Record<string, string>>({});
  const [apiKey, setApiKey] = createSignal('');
  const [authorizationCode, setAuthorizationCode] = createSignal('');
  const [authorization, setAuthorization] = createSignal<ProviderAuthAuthorization | null>(null);
  const [showSignInDetails, setShowSignInDetails] = createSignal(false);
  const [isSubmitting, setIsSubmitting] = createSignal(false);
  const [isSubmittingRedirect, setIsSubmittingRedirect] = createSignal(false);
  const [isCheckingSignIn, setIsCheckingSignIn] = createSignal(false);
  const [errorMessage, setErrorMessage] = createSignal('');
  let authController: AbortController | undefined;
  let redirectController: AbortController | undefined;
  let initialProviderApplied = false;
  /** This dialog saved a sign-in for this provider that OpenCode has not confirmed. */
  let uncheckedProviderID: string | undefined;

  function abortAuthorization() {
    authController?.abort(new Error('Provider authorization cancelled'));
    redirectController?.abort(new Error('Provider authorization cancelled'));
    authController = undefined;
    redirectController = undefined;
  }

  function cancelAuthorization() {
    abortAuthorization();
    setIsSubmitting(false);
    setIsSubmittingRedirect(false);
    setIsCheckingSignIn(false);
  }

  onCleanup(abortAuthorization);

  const providers = createMemo(() => {
    if (props.isLoadingProviders) return [];
    const byID = new Map(
      props.catalogProviders.map((provider) => [
        provider.id,
        {
          id: provider.id,
          name: provider.name,
          methods: state.providerAuthMethods[provider.id] ?? [
            provider.id === 'claude-agent' ? CLAUDE_AGENT_AUTH_METHOD : GENERIC_API_METHOD,
          ],
        },
      ])
    );
    for (const [id, methods] of Object.entries(state.providerAuthMethods)) {
      if (!byID.has(id)) byID.set(id, { id, name: providerName(id), methods });
    }
    return [...byID.values()]
      .filter(
        (provider) =>
          props.setup !== 'api' || provider.methods.some((method) => method.type === 'api')
      )
      .toSorted((a, b) => a.name.localeCompare(b.name));
  });
  const filteredProviders = createMemo(() => {
    const query = providerQuery().trim().toLocaleLowerCase();
    if (!query) return providers();
    return providers().filter((provider) =>
      [provider.name, provider.id].some((value) => value.toLocaleLowerCase().includes(query))
    );
  });
  const selectedProvider = createMemo(() =>
    providers().find((provider) => provider.id === providerID())
  );
  const selectedMethod = createMemo(() => {
    const index = methodIndex();
    return index === null ? undefined : selectedProvider()?.methods[index];
  });
  const displayedMethods = createMemo(() =>
    (selectedProvider()?.methods ?? [])
      .map((method, index) => ({
        method,
        // Display order must not change the server's authorization method index.
        index,
        ...authMethodPresentation(providerID(), method),
      }))
      .filter((entry) => props.setup !== 'api' || entry.method.type === 'api')
      .toSorted((a, b) => a.order - b.order)
  );
  const usesClaudeCodeLogin = () =>
    providerID() === 'claude-agent' && selectedMethod()?.type === 'external';
  const visiblePrompts = createMemo(() => {
    const prompts = selectedMethod()?.prompts ?? [];
    return prompts.filter((prompt) => !prompt.hidden && promptIsVisible(prompt, inputs(), prompts));
  });

  function close() {
    cancelAuthorization();
    props.onClose();
  }

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    };
    document.addEventListener('keydown', onKeyDown);
    cleanups.push(() => document.removeEventListener('keydown', onKeyDown));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  function chooseProvider(id: string) {
    setProviderID(id);
    setProviderQuery('');
    setActiveProviderIndex(0);
    setMethodIndex(null);
    setInputs({});
    setApiKey('');
    setAuthorization(null);
    setAuthorizationCode('');
    setErrorMessage('');
    if (props.setup === 'api') {
      const methods = providers().find((provider) => provider.id === id)?.methods ?? [];
      const index = methods.findIndex((method) => method.type === 'api');
      if (index >= 0 && methods.filter((method) => method.type === 'api').length === 1) {
        chooseMethod(index, methods[index]);
      }
    }
  }

  createEffect(
    () => ({
      loading: props.isLoadingProviders,
      id: props.initialProviderID?.trim(),
      methodID: props.initialMethodID,
      providerOptions: providers(),
    }),
    ({ loading, id, methodID, providerOptions }) => {
      if (initialProviderApplied || loading) return;
      initialProviderApplied = true;
      // Applied once when providers load; later changes belong to the user's own selection.
      untrack(() => {
        const provider = providerOptions.find((option) => option.id === id);
        if (!id || !provider) return;
        chooseProvider(id);
        if (!methodID) return;
        const index = provider.methods.findIndex(
          (method) =>
            method.id === methodID ||
            (!method.id &&
              methodID === 'chatgpt-browser' &&
              authMethodPresentation(id, method).label === 'ChatGPT via Codex')
        );
        if (index >= 0) chooseMethod(index, provider.methods[index]);
      });
    }
  );

  function handleProviderSearchKeyDown(event: KeyboardEvent) {
    const options = filteredProviders();
    if (options.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveProviderIndex((index) => Math.min(index + 1, options.length - 1));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveProviderIndex((index) => Math.max(index - 1, 0));
      return;
    }
    if (event.key === 'Enter' && options.length > 0) {
      event.preventDefault();
      chooseProvider(options[activeProviderIndex()]?.id ?? options[0]!.id);
    }
  }

  function chooseMethod(index: number, method = selectedProvider()?.methods[index]) {
    cancelAuthorization();
    setMethodIndex(index);
    setInputs(
      Object.fromEntries(
        (method?.prompts ?? []).flatMap((prompt) =>
          !prompt.hidden && prompt.default !== undefined ? [[prompt.key, prompt.default]] : []
        )
      )
    );
    setApiKey('');
    setAuthorization(null);
    setAuthorizationCode('');
    setErrorMessage('');
  }

  const skipMethods = () => props.setup === 'api' && displayedMethods().length === 1;
  function returnToMethods() {
    if (skipMethods()) setProviderID(null);
    cancelAuthorization();
    setAuthorization(null);
    setAuthorizationCode('');
    setInputs({});
    setApiKey('');
    setErrorMessage('');
    setMethodIndex(null);
  }

  function updateInput(key: string, value: string) {
    setInputs((current) => ({ ...current, [key]: value }));
  }

  function requiredInputsArePresent() {
    return visiblePrompts().every(
      (prompt) => prompt.required === false || Boolean(inputs()[prompt.key]?.trim())
    );
  }

  async function connect() {
    if (isSubmitting()) return;
    const id = providerID();
    const index = methodIndex();
    const method = selectedMethod();
    if (!id || index === null || !method || !requiredInputsArePresent()) return;

    setIsSubmitting(true);
    setShowSignInDetails(false);
    setErrorMessage('');
    const controller = new AbortController();
    authController = controller;
    // Only a failed sign-in is replaced. A working one stays saved beside the new account.
    const replacement =
      providerRequiresReconnection(id) || uncheckedProviderID === id
        ? { reauthenticate: true }
        : {};
    try {
      if (method.type === 'api') {
        if (!apiKey().trim()) return;
        const connected = await client.config.connectApiProvider(
          {
            providerID: id,
            key: apiKey().trim(),
            metadata: visiblePromptInputs(visiblePrompts(), inputs()),
            ...replacement,
          },
          { signal: controller.signal }
        );
        if (controller.signal.aborted) return;
        if (connected !== true) throw new Error('Provider credentials were not saved. Try again.');
        finish();
        return;
      }

      const nextAuthorization = await client.config.authorizeProvider(
        {
          providerID: id,
          method: index,
          inputs: visiblePromptInputs(visiblePrompts(), inputs()),
          ...replacement,
        },
        { signal: controller.signal }
      );
      if (controller.signal.aborted) return;
      if (nextAuthorization.method === 'complete') {
        if (nextAuthorization.pendingCheck) {
          uncheckedProviderID = id;
          setIsCheckingSignIn(true);
          const confirmed = await client.config.completeProviderAuth(
            { providerID: id, method: index },
            { signal: controller.signal }
          );
          if (controller.signal.aborted) return;
          if (confirmed !== true) throw new Error('Sign-in was not confirmed. Try again.');
        }
        finish();
        return;
      }
      setAuthorization(nextAuthorization);
      if (nextAuthorization.url) {
        postMessage({ type: 'vscode/open-external', payload: { url: nextAuthorization.url } });
      }
      if (nextAuthorization.method === 'auto') {
        const connected = await client.config.completeProviderAuth(
          {
            providerID: id,
            method: index,
            attemptID: nextAuthorization.attemptID,
          },
          { signal: controller.signal }
        );
        if (controller.signal.aborted) return;
        if (connected !== true)
          throw new Error('Provider authorization did not complete. Try again.');
        finish();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (authController === controller) {
        authController = undefined;
        setIsSubmitting(false);
        setIsCheckingSignIn(false);
      }
    }
  }

  async function submitCode() {
    if (isSubmitting()) return;
    const id = providerID();
    const index = methodIndex();
    const code = authorizationCode().trim();
    if (!id || index === null || !code) return;
    setIsSubmitting(true);
    setErrorMessage('');
    const controller = new AbortController();
    authController = controller;
    try {
      const connected = await client.config.completeProviderAuth(
        {
          providerID: id,
          method: index,
          code,
          attemptID: authorization()?.attemptID,
        },
        { signal: controller.signal }
      );
      if (controller.signal.aborted) return;
      if (connected !== true)
        throw new Error('Provider authorization did not complete. Try again.');
      finish();
    } catch (error) {
      if (!controller.signal.aborted) {
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (authController === controller) {
        authController = undefined;
        setIsSubmitting(false);
      }
    }
  }

  const canPasteRedirect = () =>
    authorization()?.method === 'auto' && authorization()?.paste === true;

  async function submitRedirect() {
    const id = providerID();
    const index = methodIndex();
    const active = authController;
    const code = authorizationCode().trim();
    if (
      !canPasteRedirect() ||
      !active ||
      active.signal.aborted ||
      isSubmittingRedirect() ||
      !code ||
      !id ||
      index === null
    )
      return;
    const controller = new AbortController();
    redirectController = controller;
    setIsSubmittingRedirect(true);
    setErrorMessage('');
    try {
      const accepted = await client.config.completeProviderAuth(
        {
          providerID: id,
          method: index,
          attemptID: authorization()?.attemptID,
          code,
          submitOnly: true,
        },
        { signal: controller.signal }
      );
      if (controller.signal.aborted || authController !== active) return;
      if (accepted !== true) throw new Error('Redirect URL was not accepted. Try again.');
      setAuthorizationCode('');
    } catch (error) {
      if (!controller.signal.aborted && authController === active)
        setErrorMessage(error instanceof Error ? error.message : String(error));
    } finally {
      if (redirectController === controller) {
        redirectController = undefined;
        setIsSubmittingRedirect(false);
      }
    }
  }

  function finish() {
    cancelAuthorization();
    const id = providerID();
    if (id) resolveProviderAuthFailure(id);
    if (id === 'openai') codexLoginWarningDismissal.reset();
    setApiKey('');
    setAuthorizationCode('');
    setInputs({});
    postMessage({ type: 'providers/auth-changed' });
    props.onConnected?.();
    props.onClose();
  }

  function useTerminal() {
    cancelAuthorization();
    const id = providerID();
    if (id === 'claude-agent') {
      openProviderSetup(id);
      return;
    }
    openProviderSetup();
    props.onClose();
  }

  const canConnect = createMemo(
    () =>
      requiredInputsArePresent() &&
      (selectedMethod()?.type !== 'api' || Boolean(apiKey().trim())) &&
      !isSubmitting()
  );

  const dialog = () => (
    <Portal>
      <div class="provider-connect-overlay">
        <div
          ref={modalFocus()}
          class={[
            'provider-connect-dialog service-dialog',
            { 'is-claude-code-login': usesClaudeCodeLogin() },
          ]}
          role="dialog"
          aria-modal="true"
          aria-labelledby="provider-connect-title"
        >
          <ProviderDialogHeader
            id="provider-connect-title"
            icon={usesClaudeCodeLogin() ? terminalIcon : lockIcon}
            title={
              usesClaudeCodeLogin()
                ? 'Sign in with Claude Code'
                : props.setup && authorization()?.method === 'auto'
                  ? 'Finish in your browser'
                  : props.setup === 'api'
                    ? 'Use an API key'
                    : props.setup === 'chatgpt'
                      ? 'Sign in with ChatGPT'
                      : props.reauthentication
                        ? 'Re-authenticate provider'
                        : 'Connect provider'
            }
            provider={usesClaudeCodeLogin() ? undefined : selectedProvider()?.name}
            onClose={close}
          />

          <div class={['provider-connect-body', { 'is-provider-list': !providerID() }]}>
            <Show
              when={providerID()}
              fallback={
                <div class="provider-connect-provider-step">
                  <div class="provider-connect-intro">
                    Choose a provider to connect to OpenCode.
                  </div>
                  <Show when={!props.isLoadingProviders} fallback={<ProviderListSkeleton />}>
                    <div class="provider-connect-picker">
                      <input
                        class="provider-connect-search"
                        type="text"
                        role="combobox"
                        aria-label="Search providers"
                        aria-autocomplete="list"
                        aria-expanded="true"
                        aria-controls="provider-connect-options"
                        aria-activedescendant={
                          filteredProviders()[activeProviderIndex()]
                            ? `provider-connect-option-${activeProviderIndex()}`
                            : undefined
                        }
                        value={providerQuery()}
                        placeholder="Search providers"
                        onInput={(event) => {
                          setProviderQuery(event.currentTarget.value);
                          setActiveProviderIndex(0);
                        }}
                        onKeyDown={handleProviderSearchKeyDown}
                        autocomplete="off"
                      />
                      <ProviderOptions
                        providers={filteredProviders()}
                        apiOnly={props.setup === 'api'}
                        activeIndex={activeProviderIndex()}
                        selectedProviderID={providerID()}
                        filtered={providerQuery().trim().length > 0}
                        onActivate={setActiveProviderIndex}
                        onSelect={chooseProvider}
                      />
                    </div>
                  </Show>
                  <Show when={props.providerLoadError}>
                    <Notice
                      tone="error"
                      title="Could not load the full provider catalog"
                      action={
                        <Show when={props.onRetry}>
                          <button type="button" onClick={() => props.onRetry?.()}>
                            Retry
                          </button>
                        </Show>
                      }
                    >
                      <p>
                        Showing available authentication plugins only. {props.providerLoadError}
                      </p>
                    </Notice>
                  </Show>
                </div>
              }
            >
              <Show when={!props.isLoadingProviders} fallback={<ProviderListSkeleton />}>
                <Show
                  when={selectedMethod()}
                  fallback={
                    <div class="provider-connect-methods">
                      <Show when={!props.lockProvider}>
                        <button
                          type="button"
                          class="provider-connect-back"
                          onClick={() => setProviderID(null)}
                        >
                          <BackArrowIcon />
                          Back to providers
                        </button>
                      </Show>
                      <div class="provider-connect-intro">Choose how you want to authenticate.</div>
                      <For each={displayedMethods()}>
                        {(entry) => (
                          <button
                            type="button"

                            class={[
                              'provider-connect-method',
                              { 'has-description': Boolean(entry.description) },
                            ]}
                            onClick={() => chooseMethod(entry.index)}
                          >
                            <span class="provider-connect-method-copy">
                              <span class="provider-connect-method-heading">
                                <span>{entry.label}</span>
                                <Show when={entry.recommended}>
                                  <span class="provider-connect-method-recommendation">
                                    Recommended
                                  </span>
                                </Show>
                              </span>
                              <Show when={entry.description}>
                                <span
                                  class="provider-connect-method-description"
                                  title={entry.description}
                                >
                                  {entry.description}
                                </span>
                              </Show>
                            </span>
                            <span class="provider-connect-method-type">
                              {entry.method.type === 'api'
                                ? 'API key'
                                : entry.method.type === 'external'
                                  ? 'External credentials'
                                  : 'OAuth'}
                            </span>
                          </button>
                        )}
                      </For>
                      <Show when={(selectedProvider()?.methods.length ?? 0) === 0}>
                        <div class="provider-connect-empty">
                          This provider has no embedded authentication methods.{' '}
                          {supportsTerminals()
                            ? 'Use terminal setup instead.'
                            : 'Run opencode auth login in a terminal instead.'}
                        </div>
                      </Show>
                    </div>
                  }
                >
                  {(method) => (
                    <form
                      class="provider-connect-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void (authorization()?.method === 'code'
                          ? submitCode()
                          : canPasteRedirect()
                            ? submitRedirect()
                            : connect());
                      }}
                    >
                      <Show when={!usesClaudeCodeLogin()}>
                        <button
                          type="button"
                          class="provider-connect-back"
                          onClick={() => (props.setup === 'chatgpt' ? close() : returnToMethods())}
                        >
                          <BackArrowIcon />
                          {props.setup === 'chatgpt'
                            ? 'Choose another service'
                            : skipMethods()
                              ? 'Back to providers'
                              : 'Back to methods'}
                        </button>
                      </Show>
                      <Show when={!authorization()}>
                        <Show when={usesClaudeCodeLogin()}>
                          <p>Run this command in a terminal, then return here to confirm.</p>
                          <div class="provider-connect-command">
                            <div class="provider-connect-command-field">
                              <code>{CLAUDE_LOGIN_COMMAND}</code>
                              <CopyIconButton text={CLAUDE_LOGIN_COMMAND} label="command" />
                            </div>
                            <Show when={supportsTerminals()}>
                              <button
                                type="button"
                                class="provider-connect-secondary gap-1.5"
                                aria-label="Run in terminal"
                                title="Run in terminal"
                                disabled={isSubmitting()}
                                onClick={() => openProviderSetup('claude-agent')}
                              >
                                <UiIcon
                                  source={terminalIcon}
                                  width={15}
                                  height={15}
                                  aria-hidden="true"
                                />
                                Run
                              </button>
                            </Show>
                          </div>
                        </Show>
                        <Show when={method().type === 'oauth' && visiblePrompts().length === 0}>
                          <div class="provider-connect-oauth-handoff">
                            <div>
                              <div class="provider-connect-oauth-title">
                                Continue with {selectedProvider()?.name}
                              </div>
                              <div class="provider-connect-oauth-copy">
                                OpenCode will guide you through authorization and securely store the
                                resulting credential.
                              </div>
                            </div>
                          </div>
                        </Show>
                        <For each={visiblePrompts()}>
                          {(prompt) => (
                            <div class="provider-connect-field">
                              <span>{prompt.message}</span>
                              <Show
                                when={prompt.type === 'select'}
                                fallback={
                                  <input
                                    class="provider-connect-input"
                                    type="text"
                                    value={inputs()[prompt.key] ?? ''}
                                    // SAFETY: The surrounding shape or discriminator check establishes the ProviderAuthPromptText contract used below.
                                    placeholder={(prompt as ProviderAuthPromptText).placeholder}
                                    onInput={(event) =>
                                      updateInput(prompt.key, event.currentTarget.value)
                                    }
                                    disabled={isSubmitting()}
                                    required={prompt.required !== false}
                                  />
                                }
                              >
                                <PromptSelect
                                  // SAFETY: The surrounding shape or discriminator check establishes the ProviderAuthPromptSelect contract used below.
                                  prompt={prompt as ProviderAuthPromptSelect}
                                  value={inputs()[prompt.key] ?? ''}
                                  onChange={(value) => updateInput(prompt.key, value)}
                                  disabled={isSubmitting()}
                                />
                              </Show>
                            </div>
                          )}
                        </For>
                        <Show when={method().type === 'api'}>
                          <label class="provider-connect-field">
                            <span>
                              {props.setup === 'api'
                                ? `${selectedProvider()?.name} API key`
                                : 'API key'}
                            </span>
                            <input
                              class="provider-connect-input"
                              type="password"
                              value={apiKey()}
                              onInput={(event) => setApiKey(event.currentTarget.value)}
                              autocomplete="off"
                              disabled={isSubmitting()}
                              required
                            />
                          </label>
                        </Show>
                      </Show>

                      <Show when={authorization()}>
                        {(auth) => (
                          <div class="provider-connect-authorization">
                            <Show when={props.setup && auth().method === 'auto' && isSubmitting()}>
                              <p role="status">
                                Waiting for sign-in. Finish in your browser, then come back here.
                                You can cancel without reinstalling OpenCode.
                              </p>
                            </Show>
                            <AuthorizationInstructions text={auth().instructions} />
                            <Show when={auth().url}>
                              <div class="provider-connect-field">
                                <label for="provider-connect-authorization-url">
                                  Authorization URL
                                </label>
                                <div class="provider-connect-url">
                                  <input
                                    id="provider-connect-authorization-url"
                                    class="provider-connect-url-input"
                                    type="text"
                                    value={auth().url}
                                    readonly
                                    onFocus={(event) => event.currentTarget.select()}
                                  />
                                  <CopyIconButton text={auth().url} label="authorization URL" />
                                </div>
                              </div>
                              <button
                                type="button"
                                class="provider-connect-secondary"
                                onClick={() =>
                                  postMessage({
                                    type: 'vscode/open-external',
                                    payload: { url: auth().url },
                                  })
                                }
                              >
                                {props.setup ? 'Reopen sign-in page' : 'Open authorization page'}
                              </button>
                            </Show>
                            <Show when={canPasteRedirect()}>
                              <div
                                id="provider-connect-redirect-help"
                                class="provider-connect-intro"
                              >
                                If your browser cannot reach this machine, paste the full URL it
                                redirected to.
                                <Show when={isSubmitting()}>
                                  {' '}
                                  Automatic sign-in is still active.
                                </Show>
                              </div>
                            </Show>
                            <Show when={auth().method === 'code' || canPasteRedirect()}>
                              <label class="provider-connect-field">
                                <span>
                                  {canPasteRedirect()
                                    ? 'Browser redirect URL'
                                    : 'Authorization code'}
                                </span>
                                <input
                                  class="provider-connect-input"
                                  type="text"
                                  value={authorizationCode()}
                                  onInput={(event) =>
                                    setAuthorizationCode(event.currentTarget.value)
                                  }
                                  disabled={
                                    canPasteRedirect() ? isSubmittingRedirect() : isSubmitting()
                                  }
                                  placeholder={
                                    canPasteRedirect() ? 'Paste the full redirect URL' : undefined
                                  }
                                  aria-describedby={
                                    canPasteRedirect()
                                      ? 'provider-connect-redirect-help'
                                      : undefined
                                  }
                                  autocomplete="off"
                                  spellcheck={false}
                                  required={!canPasteRedirect()}
                                />
                              </label>
                            </Show>
                          </div>
                        )}
                      </Show>

                      <Show when={isCheckingSignIn()}>
                        <ServiceActivity>
                          Checking your Claude Code login. This can take up to a minute.
                        </ServiceActivity>
                      </Show>
                      <Show when={errorMessage()}>
                        <Notice tone="error" message={errorMessage()!} />
                      </Show>

                      <div class="provider-connect-actions">
                        <button
                          type="button"
                          class={
                            usesClaudeCodeLogin()
                              ? 'provider-connect-back'
                              : 'provider-connect-secondary'
                          }
                          onClick={() => (props.setup ? close() : returnToMethods())}
                        >
                          <Show when={usesClaudeCodeLogin()} fallback="Cancel">
                            <BackArrowIcon />
                            Back to methods
                          </Show>
                        </button>
                        <button
                          type="submit"
                          class="provider-connect-primary"
                          disabled={
                            canPasteRedirect()
                              ? !isSubmitting() ||
                                isSubmittingRedirect() ||
                                !authorizationCode().trim()
                              : !canConnect() ||
                                Boolean(authorization() && authorization()?.method !== 'code')
                          }
                        >
                          {canPasteRedirect()
                            ? isSubmittingRedirect()
                              ? 'Submitting redirect URL...'
                              : 'Submit redirect URL'
                            : isSubmitting()
                              ? authorization()?.method === 'auto'
                                ? 'Waiting for authorization...'
                                : isCheckingSignIn()
                                  ? 'Checking...'
                                  : 'Connecting...'
                              : authorization()?.method === 'code'
                                ? 'Complete connection'
                                : usesClaudeCodeLogin()
                                  ? errorMessage()
                                    ? 'Check again'
                                    : "I've signed in"
                                  : method().type === 'oauth'
                                    ? 'Continue'
                                    : 'Connect'}
                        </button>
                      </div>
                    </form>
                  )}
                </Show>
              </Show>
            </Show>
          </div>

          <Show when={supportsTerminals() && !usesClaudeCodeLogin()}>
            <div class="provider-connect-footer">
              <span>Provider not listed or having trouble?</span>
              <button type="button" onClick={useTerminal} disabled={isSubmitting()}>
                Use terminal setup
              </button>
            </div>
          </Show>
        </div>
      </div>
    </Portal>
  );

  // Keep code entry, redirect fallback and provider-specific errors in the standard form.
  const browserHandoff = () =>
    props.setup === 'chatgpt' &&
    authorization()?.method === 'auto' &&
    authorization()?.url &&
    isSubmitting() &&
    !showSignInDetails();
  return (
    <Show when={browserHandoff()} fallback={dialog()}>
      <Portal>
        <div class="provider-connect-overlay setup-handoff">
          <div
            ref={modalFocus()}
            class="server-status-surface"
            role="dialog"
            aria-modal="true"
            aria-labelledby="setup-handoff-title"
          >
            <div class="server-status-content">
              <SetupStep connect back={close} />
              <ServiceHeading
                icon={lockIcon}
                id="setup-handoff-title"
                title="Finish in your browser"
                description="Sign in with ChatGPT, then come back to Varro. We’ll check for your connection here."
              />
              <div class="setup-card setup-progress">
                <span class="flex items-center gap-2">
                  <UiIcon source={checkIcon} /> OpenCode is running
                </span>
                <ServiceActivity>Waiting for sign-in</ServiceActivity>
              </div>
              <SetupLink primary label="Reopen sign-in page" url={authorization()?.url ?? ''} />
              <div class="server-status-recovery-actions">
                <ServiceAction icon={arrowLeftIcon} variant="link" onClick={close}>
                  Choose another service
                </ServiceAction>
                <ServiceAction
                  icon={navArrowDownIcon}
                  variant="link"
                  onClick={() => setShowSignInDetails(true)}
                >
                  {canPasteRedirect() ? 'Paste a redirect URL' : 'Show sign-in details'}
                </ServiceAction>
              </div>
              <p class="service-hint">
                You can cancel and come back later. You won’t need to install OpenCode again.
              </p>
            </div>
          </div>
        </div>
      </Portal>
    </Show>
  );
}

const GENERIC_API_METHOD: ProviderAuthMethod = { type: 'api', label: 'API key' };
const CLAUDE_LOGIN_COMMAND = 'claude auth login';
const CLAUDE_AGENT_AUTH_METHOD: ProviderAuthMethod = {
  type: 'external',
  label: `Claude Code login (${CLAUDE_LOGIN_COMMAND})`,
};

type AuthMethodPresentation = {
  label: string;
  description?: string;
  order: number;
  recommended?: boolean;
};

function authMethodPresentation(
  providerID: string | null,
  method: ProviderAuthMethod
): AuthMethodPresentation {
  if (providerID === 'openai') {
    if (method.type === 'api' && method.label === 'API key') {
      return {
        label: 'OpenAI API key',
        description: 'Uses separate API billing.',
        order: 3,
      };
    }
    if (method.type === 'oauth') {
      // V1 does not supply method IDs. Match only known labels in that case.
      switch (method.id ?? method.label) {
        case 'chatgpt-browser':
        case 'Codex browser':
        case 'Codex browser (legacy)':
          return {
            label: 'ChatGPT via Codex',
            description: 'Usage limits and reset credits when available.',
            order: 0,
            recommended: true,
          };
        case 'chatgpt-headless':
        case 'Codex device code':
        case 'Codex device code (legacy)':
          return {
            label: 'ChatGPT via Codex device code',
            description: 'Sign in using a device code.',
            order: 1,
          };
        case 'chatgpt-token-sharing':
        case 'Sign in with ChatGPT':
          return {
            label: 'ChatGPT token sharing',
            description: 'View usage limits in ChatGPT settings.',
            order: 2,
          };
      }
    }
  }
  return { label: method.label, order: 3 };
}

function BackArrowIcon() {
  return <UiIcon source={arrowLeftIcon} width={11} height={11} aria-hidden="true" />;
}

function ProviderListSkeleton() {
  return (
    <div class="provider-connect-skeleton" aria-hidden="true">
      <div class="provider-connect-skeleton-search" />
      <For each={[0, 1, 2, 3, 4]}>
        {(index) => (
          <div class="provider-connect-skeleton-row">
            <span style={{ width: `${42 + ((index * 13) % 31)}%` }} />
            <span />
          </div>
        )}
      </For>
    </div>
  );
}

function ProviderOptions(props: {
  apiOnly: boolean;
  providers: Array<{ id: string; name: string; methods: ProviderAuthMethod[] }>;
  activeIndex: number;
  selectedProviderID: string | null;
  filtered: boolean;
  onActivate: (index: number) => void;
  onSelect: (providerID: string) => void;
}) {
  let optionsRef: HTMLDivElement | undefined;
  const [scrollTop, setScrollTop] = createSignal(0);
  const [clientHeight, setClientHeight] = createSignal(0);
  const [scrollHeight, setScrollHeight] = createSignal(0);

  const updateScrollMetrics = () => {
    if (!optionsRef) return;
    setScrollTop(optionsRef.scrollTop);
    setClientHeight(optionsRef.clientHeight);
    setScrollHeight(optionsRef.scrollHeight);
  };

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    updateScrollMetrics();
    if (!optionsRef)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    const observer = new ResizeObserver(updateScrollMetrics);
    observer.observe(optionsRef);
    cleanups.push(() => observer.disconnect());

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(
    () => props.providers.length,
    () => queueMicrotask(updateScrollMetrics)
  );

  const thumbHeight = createMemo(() => {
    if (scrollHeight() <= clientHeight()) return 0;
    return Math.max(24, (clientHeight() * clientHeight()) / scrollHeight());
  });
  const thumbTop = createMemo(() => {
    const availableTrack = clientHeight() - thumbHeight();
    const availableScroll = scrollHeight() - clientHeight();
    return availableScroll > 0 ? (scrollTop() / availableScroll) * availableTrack : 0;
  });

  return (
    <div class="provider-connect-options-shell">
      <div
        ref={(element) => (optionsRef = element)}
        id="provider-connect-options"
        class="provider-connect-options"
        role="listbox"
        onScroll={updateScrollMetrics}
      >
        <For each={props.providers}>
          {(provider, index) => (
            <button
              id={`provider-connect-option-${index()}`}
              type="button"
              class={`provider-connect-option ${index() === props.activeIndex ? 'is-active' : ''}`}
              role="option"
              aria-selected={ariaBoolean(provider.id === props.selectedProviderID)}
              onPointerMove={() => props.onActivate(index())}
              onClick={() => props.onSelect(provider.id)}
            >
              <span class="provider-connect-option-name">{provider.name}</span>
              <Show when={provider.name.toLocaleLowerCase() !== provider.id.toLocaleLowerCase()}>
                <span class="provider-connect-option-id">{provider.id}</span>
              </Show>
              <Show when={!props.apiOnly}>
                <span class="provider-connect-method-count">
                  {provider.methods.length} {provider.methods.length === 1 ? 'method' : 'methods'}
                </span>
              </Show>
            </button>
          )}
        </For>
        <Show when={props.providers.length === 0}>
          <div class="provider-connect-empty">
            {props.filtered ? 'No matching providers.' : 'No providers available.'}
          </div>
        </Show>
      </div>
      <Show when={thumbHeight() > 0}>
        <div class="provider-connect-scrollbar" aria-hidden="true">
          <div
            class="provider-connect-scrollbar-thumb"
            style={{ height: `${thumbHeight()}px`, transform: `translateY(${thumbTop()}px)` }}
          />
        </div>
      </Show>
    </div>
  );
}

function AuthorizationInstructions(props: { text: string }) {
  const code = () => props.text.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/)?.[0];
  return (
    <div class="provider-connect-instructions">
      <span>{props.text}</span>
      <Show when={code()}>
        {(value) => <CopyIconButton text={value()} label="authorization code" />}
      </Show>
    </div>
  );
}

function PromptSelect(props: {
  prompt: ProviderAuthPromptSelect;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = createSignal(false);
  const [activeIndex, setActiveIndex] = createSignal(0);
  let rootRef: HTMLDivElement | undefined;
  let bodyRef: HTMLElement | null = null;
  const listboxID = () => `provider-prompt-${props.prompt.key}-options`;
  const selectedIndex = () =>
    Math.max(
      0,
      props.prompt.options.findIndex((option) => option.value === props.value)
    );
  const selectedOption = () => props.prompt.options.find((option) => option.value === props.value);

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    bodyRef = rootRef?.closest<HTMLElement>('.provider-connect-body') ?? null;
    const onPointerDown = (event: PointerEvent) => {
      // SAFETY: The surrounding shape or discriminator check establishes the Node contract used below.
      if (!rootRef?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    cleanups.push(() => {
      document.removeEventListener('pointerdown', onPointerDown);
      bodyRef?.classList.remove('has-open-select');
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(open, (isOpen) => {
    bodyRef?.classList.toggle('has-open-select', isOpen);
  });

  function openMenu() {
    if (props.disabled) return;
    setActiveIndex(selectedIndex());
    setOpen(true);
  }

  function choose(index: number) {
    const option = props.prompt.options[index];
    if (!option) return;
    props.onChange(option.value);
    setActiveIndex(index);
    setOpen(false);
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (props.disabled) return;
    if (event.key === 'Escape' && open()) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open()) {
        openMenu();
        return;
      }
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex(
        (index) => (index + direction + props.prompt.options.length) % props.prompt.options.length
      );
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && !open()) {
      event.preventDefault();
      openMenu();
      return;
    }
    if (event.key === 'Enter' && open()) {
      event.preventDefault();
      choose(activeIndex());
    }
  }

  return (
    <div ref={(element) => (rootRef = element)} class="provider-connect-select">
      <button
        type="button"
        class={`provider-connect-select-trigger ${open() ? 'is-open' : ''}`}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={ariaBoolean(open())}
        aria-controls={listboxID()}
        aria-activedescendant={open() ? `${listboxID()}-${activeIndex()}` : undefined}
        disabled={props.disabled}
        onClick={() => (open() ? setOpen(false) : openMenu())}
        onKeyDown={handleKeyDown}
      >
        <span class={selectedOption() ? '' : 'provider-connect-select-placeholder'}>
          {selectedOption()?.label ?? 'Select an option'}
        </span>
        <UiIcon source={navArrowDownIcon} width={14} height={14} aria-hidden="true" />
      </button>
      <Show when={open()}>
        <div id={listboxID()} class="provider-connect-select-options" role="listbox">
          <For each={props.prompt.options}>
            {(option, index) => (
              <button
                id={`${listboxID()}-${index()}`}
                type="button"
                class={`provider-connect-select-option ${index() === activeIndex() ? 'is-active' : ''}`}
                role="option"
                aria-selected={ariaBoolean(option.value === props.value)}
                onPointerMove={() => setActiveIndex(index())}
                onClick={() => choose(index())}
              >
                <span>{option.label}</span>
                <Show when={option.hint}>
                  <span class="provider-connect-select-hint">{option.hint}</span>
                </Show>
                <Show when={option.value === props.value}>
                  <UiIcon source={checkIcon} width={13} height={13} aria-hidden="true" />
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

function promptIsVisible(
  prompt: NonNullable<ProviderAuthMethod['prompts']>[number],
  inputs: Record<string, string>,
  prompts: NonNullable<ProviderAuthMethod['prompts']>,
  visited = new Set<string>()
): boolean {
  if (visited.has(prompt.key)) return false;
  if (!prompt.when) return true;
  const nextVisited = new Set(visited).add(prompt.key);
  const conditions = Array.isArray(prompt.when) ? prompt.when : [prompt.when];
  return conditions.every((condition) => {
    const dependency = prompts.find((entry) => entry.key === condition.key && entry.hidden);
    const value = dependency
      ? promptIsVisible(dependency, inputs, prompts, nextVisited)
        ? dependency.default
        : undefined
      : inputs[condition.key];
    const matches = value === condition.value;
    return condition.op === 'eq' ? matches : !matches;
  });
}

function visiblePromptInputs(
  prompts: NonNullable<ProviderAuthMethod['prompts']>,
  inputs: Record<string, string>
) {
  return Object.fromEntries(
    prompts
      .map((prompt) => [prompt.key, inputs[prompt.key]?.trim() ?? ''])
      .filter(([, value]) => value)
  );
}

function providerName(providerID: string) {
  const configured = state.providers.find((provider) => provider.id === providerID);
  if (configured) return configured.name;
  return providerID
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toLocaleUpperCase() + part.slice(1))
    .join(' ');
}
