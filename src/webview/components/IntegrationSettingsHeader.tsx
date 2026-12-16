import { onSettled, Show } from 'solid-js';
import { requestComposerFocus } from '../lib/state';
import { plusIcon } from '../lib/ui-icons';
import { NavArrowLeftControlIcon } from './ControlIcons';
import { UiIcon } from './UiIcon';

export const INTEGRATION_SCOPES = [
  { scope: 'global', label: 'Global', description: 'Applies unless a project overrides it.' },
  {
    scope: 'project',
    label: 'This project',
    description: 'Overrides Global for this project only.',
  },
] as const;

export function IntegrationSettingsHeader(props: {
  title: string;
  activity: string;
  showAdd: boolean;
  saving: boolean;
  onAdd: () => void;
  onBack: () => void;
}) {
  let backButton: HTMLButtonElement | undefined;
  onSettled(() => backButton?.focus());

  return (
    <header class="mcp-settings-header">
      <div class="mcp-settings-header-inner">
        <button
          ref={(element) => {
            backButton = element;
          }}
          type="button"
          class="chat-header-btn"
          aria-label="Back"
          onClick={() => {
            props.onBack();
            requestComposerFocus();
          }}
        >
          <NavArrowLeftControlIcon class="chat-header-back-icon" />
        </button>
        <h1>{props.title}</h1>
        <Show when={props.activity}>
          <span class="mcp-settings-saving" role="status" title={props.activity}>
            <span class="mcp-settings-spinner" aria-hidden="true" />
            <span class="sr-only">{props.activity}</span>
          </span>
        </Show>
        <Show when={props.showAdd}>
          <button
            type="button"
            class="mcp-settings-add"
            aria-haspopup="dialog"
            disabled={props.saving}
            onClick={props.onAdd}
          >
            <UiIcon source={plusIcon} width={12} height={12} aria-hidden="true" />
            <span>Add</span>
          </button>
        </Show>
      </div>
    </header>
  );
}
