import arrowRightIcon from 'iconoir/icons/arrow-right.svg';
import { createUniqueId } from 'solid-js';
import { type JSX, Portal } from '@solidjs/web';
import type { McpConfigScope } from '../../shared/mcp-config';
import { modalFocus } from '../lib/modal-focus';
import { ProviderDialogHeader } from './ProviderDialogHeader';
import { UiIcon } from './UiIcon';

export function IntegrationFormActions(props: {
  submitLabel: string;
  disabled?: boolean;
  onCancel: () => void;
}) {
  return (
    <div class="mcp-settings-form-actions">
      <button type="button" onClick={() => props.onCancel()}>
        <span>Cancel</span>
      </button>
      <button type="submit" class="mcp-settings-primary" disabled={props.disabled}>
        <UiIcon source={arrowRightIcon} width={16} />
        <span>{props.submitLabel}</span>
      </button>
    </div>
  );
}

/** Modal shell for adding an MCP server or skill from its settings screen. */
export function AddIntegrationDialog(props: {
  id: string;
  title: string;
  icon: string;
  scope: McpConfigScope;
  onClose: () => void;
  children: JSX.Element;
}) {
  const titleId = createUniqueId();
  return (
    <Portal>
      <div
        class="provider-connect-overlay"
        onClick={(event) => {
          if (event.target === event.currentTarget) props.onClose();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          // Close only the dialog; the settings screen also closes on an unhandled Escape.
          event.preventDefault();
          event.stopPropagation();
          props.onClose();
        }}
      >
        <div
          ref={modalFocus()}
          id={props.id}
          class="provider-connect-dialog service-dialog mcp-add-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
        >
          <ProviderDialogHeader
            id={titleId}
            title={props.title}
            icon={props.icon}
            provider={
              props.scope === 'global' ? 'Scope: Global · All projects' : 'Scope: This project'
            }
            onClose={props.onClose}
          />
          <div class="provider-connect-body mcp-add-dialog-body">{props.children}</div>
        </div>
      </div>
    </Portal>
  );
}
