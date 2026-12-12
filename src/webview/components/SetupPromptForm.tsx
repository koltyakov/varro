import { createSignal, Show } from 'solid-js';
import type { SessionSetupGuide } from '../../shared/session-setup';
import { startSetupSession } from '../lib/session-setup';
import { state } from '../lib/state';
import { getModelRouteNames } from '../lib/state-model-selection';
import { IntegrationFormActions } from './AddIntegrationDialog';

const COPY: Record<SessionSetupGuide['kind'], { label: string; placeholder: string }> = {
  mcp: {
    label: 'What MCP server do you want to install?',
    placeholder: 'Describe the server or paste a link to its docs or repository',
  },
  skill: {
    label: 'What skill do you want to install?',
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
      <p class="mcp-settings-note">
        A new chat
        <Show when={modelName()}>
          {' '}
          with <strong>{modelName()}</strong>
        </Show>{' '}
        will guide you through setup.
      </p>
      <IntegrationFormActions
        submitLabel="Start setup chat"
        disabled={starting() || props.disabled}
        onCancel={props.onCancel}
      />
    </form>
  );
}
