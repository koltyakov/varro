import { Show } from 'solid-js';
import { searchIcon, xmarkIcon } from '../lib/ui-icons';
import { UiIcon } from './UiIcon';

/** Filters a long settings list; Escape clears the text before it closes anything else. */
export function SettingsListSearch(props: {
  value: string;
  label: string;
  onInput: (value: string) => void;
}) {
  let input: HTMLInputElement | undefined;
  return (
    <div class="mcp-settings-search">
      <UiIcon
        source={searchIcon}
        class="mcp-settings-search-icon"
        width={12}
        height={12}
        aria-hidden="true"
      />
      <input
        ref={(element) => {
          input = element;
        }}
        type="text"
        value={props.value}
        placeholder={props.label}
        aria-label={props.label}
        spellcheck={false}
        onInput={(event) => props.onInput(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !props.value) return;
          event.preventDefault();
          event.stopPropagation();
          props.onInput('');
        }}
      />
      <Show when={props.value}>
        <button
          type="button"
          class="mcp-settings-search-clear"
          aria-label="Clear search"
          onClick={() => {
            props.onInput('');
            input?.focus();
          }}
        >
          <UiIcon source={xmarkIcon} width={11} height={11} aria-hidden="true" />
        </button>
      </Show>
    </div>
  );
}
