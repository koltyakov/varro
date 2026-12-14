import { Show, createSignal } from 'solid-js';
import { state, setSelectedModel } from '../lib/state';
import {
  checkCircleIcon,
  lockIcon,
  navArrowRightIcon,
  searchIcon,
  chatBubbleQuestionIcon,
} from '../lib/ui-icons';
import type { Provider } from '../types';
import { SetupLink, SetupStep } from './OpenCodeSetup';
import { UiIcon } from './UiIcon';

export type ConnectionChoice = 'chatgpt' | 'api' | 'all';

export function ConnectionSetup(props: {
  freeModel?: Provider['models'][string];
  connect: (choice: ConnectionChoice) => void;
  close: () => void;
  checking: boolean;
  lookupFailed: boolean;
  retry: () => Promise<void>;
}) {
  const [accounts, setAccounts] = createSignal(false);
  const supportsChatGPT = () =>
    state.providerAuthMethods.openai?.some(
      (method) =>
        method.type === 'oauth' &&
        (method.id === 'chatgpt-browser' ||
          (!method.id && ['Codex browser', 'Codex browser (legacy)'].includes(method.label)))
    );
  const start = () => {
    if (!props.freeModel || state.activeSessionId) return;
    setSelectedModel({ providerID: 'opencode', modelID: props.freeModel.id });
    props.close();
  };
  return (
    <div class="server-status-surface">
      <div class="server-status-content">
        <SetupStep
          connect
          back={
            accounts() && props.freeModel
              ? () => setAccounts(false)
              : props.freeModel
                ? undefined
                : props.close
          }
        />
        <Show when={props.checking}>
          <h2 aria-live="polite">
            {props.lookupFailed ? 'Couldn’t load models' : 'Checking available models...'}
          </h2>
          <p>
            {props.lookupFailed
              ? 'OpenCode is running, but the model list didn’t load. Check the connection and try again.'
              : 'OpenCode is running. We’re checking which models you can use without signing in.'}
          </p>
          <Show when={props.lookupFailed}>
            <button
              class="server-status-action-button"
              type="button"
              onClick={() => void props.retry()}
            >
              Check again
            </button>
          </Show>
        </Show>
        <Show when={!props.checking}>
          <Show
            when={props.freeModel && !accounts()}
            fallback={
              <>
                <h2>Choose an AI service</h2>
                <p>
                  OpenCode is ready. Pick the service that will receive your questions and any code
                  you share.
                </p>
                <Show when={supportsChatGPT()}>
                  <Choice
                    icon={chatBubbleQuestionIcon}
                    label="Sign in with ChatGPT"
                    description="Via Codex · Your plan limits apply"
                    onClick={() => props.connect('chatgpt')}
                  />
                </Show>
                <Choice
                  icon={lockIcon}
                  label="Use an API key"
                  description="Your provider may bill for usage"
                  onClick={() => props.connect('api')}
                />
                <Choice
                  icon={searchIcon}
                  label="Browse all providers"
                  description="See other accounts and services"
                  onClick={() => props.connect('all')}
                />
                <p class="text-vscode-muted">
                  If you use AI at work, check which service your team supports.
                </p>
                <SetupLink
                  url="https://opencode.ai/docs/cli/providers/"
                  label="How accounts and costs work"
                />
              </>
            }
          >
            <h2>OpenCode is ready</h2>
            <p>You can start with a free model now. No sign-in or API key needed.</p>
            <div class="setup-card">
              <div class="flex items-start gap-2">
                <UiIcon
                  source={checkCircleIcon}
                  class="text-vscode-success"
                  width={18}
                  height={18}
                />
                <div>
                  <strong>{props.freeModel?.name}</strong>
                  <p>Via OpenCode · Usage limits apply</p>
                </div>
              </div>
              <button type="button" class="server-status-action-button" onClick={start}>
                Start chatting for free <span aria-hidden="true">→</span>
              </button>
            </div>
            <button type="button" class="setup-link" onClick={() => setAccounts(true)}>
              Connect my own account instead
            </button>
            <p class="border-t border-vscode-border-soft pt-4 text-vscode-muted">
              OpenCode sends your messages and shared code to the model provider. You can switch
              models later in Varro.
            </p>
            <SetupLink
              url="https://opencode.ai/docs/console/models/#free-models"
              label="How this model handles data"
            />
          </Show>
        </Show>
      </div>
    </div>
  );
}

function Choice(props: { icon: string; label: string; description: string; onClick: () => void }) {
  return (
    <button type="button" class="setup-card setup-choice" onClick={props.onClick}>
      <UiIcon source={props.icon} class="text-vscode-accent" width={18} height={18} />
      <span class="flex-1">
        <strong class="block">{props.label}</strong>
        {props.description}
      </span>
      <UiIcon source={navArrowRightIcon} width={16} height={16} />
    </button>
  );
}
