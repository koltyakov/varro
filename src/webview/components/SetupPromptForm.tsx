import chatIcon from 'iconoir/icons/chat-bubble-question.svg';
import { createSignal, Show } from 'solid-js';
import type { SessionSetupGuide } from '../../shared/session-setup';
import { startSetupSession } from '../lib/session-setup';
import { state } from '../lib/state';
import { getModelRouteNames } from '../lib/state-model-selection';
import { IntegrationFormActions } from './AddIntegrationDialog';
import { UiIcon } from './UiIcon';

const COPY: Record<SessionSetupGuide['kind'], { label: string; placeholder: string }> = {
  mcp: {
    label: 'Which server do you want to add?',
    placeholder: 'Describe the server or paste a link to its docs or repository',
  },
  skill: {
    label: 'What should the skill do?',
    placeholder: 'Describe what the skill should do, or paste a link to an existing skill',
  },
};

/** Collects an installation request and starts a guided setup chat for it. */
export function SetupPromptForm(props: {
  guide: SessionSetupGuide;
  disabled?: boolean;
  onCancel: () => void;
}) {
  const [request, setRequest] = createSignal('');
  const [starting, setStarting] = createSignal(false);

  const modelName = () => {
    const model = state.selectedModel;
    return model ? getModelRouteNames(model).modelName : '';
  };

  async function start() {
    if (starting() || props.disabled) return;
    setStarting(true);
    try {
      await startSetupSession(props.guide, request());
    } finally {
      setStarting(false);
    }
  }

  return (
    <form
      class="mcp-settings-import"
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      <label>
        {COPY[props.guide.kind].label}
        <textarea
          rows={4}
          data-autofocus
          class="mcp-settings-prompt"
          value={request()}
          disabled={starting() || props.disabled}
          placeholder={COPY[props.guide.kind].placeholder}
          onInput={(event) => setRequest(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void start();
            }
          }}
        />
      </label>
      <p class="mcp-settings-note mcp-setup-guide">
        <UiIcon source={chatIcon} width={16} />
        <span>
          <Show when={modelName()} fallback="Varro">
            <strong>{modelName()}</strong>
          </Show>{' '}
          will guide you through setup in a new chat.
        </span>
      </p>
      <IntegrationFormActions
        submitLabel="Start setup chat"
        disabled={starting() || props.disabled}
        onCancel={props.onCancel}
      />
    </form>
  );
}
