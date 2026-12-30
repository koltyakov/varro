import { Show } from 'solid-js';
import { DialogCloseButton } from './DialogCloseButton';
import { ServiceSymbol } from './ServiceStatus';
import type { ServiceTone } from './ServiceStatus';

export function ProviderDialogHeader(props: {
  id: string;
  title: string;
  icon: string;
  tone?: ServiceTone;
  provider?: string;
  onClose: () => void;
}) {
  return (
    <div class="provider-connect-header">
      <ServiceSymbol icon={props.icon} tone={props.tone} />
      <div class="min-w-0 flex-1">
        <h2 id={props.id} class="provider-connect-title">
          {props.title}
        </h2>
        <Show when={props.provider}>
          <div class="provider-connect-subtitle">{props.provider}</div>
        </Show>
      </div>
      <DialogCloseButton onClick={props.onClose} />
    </div>
  );
}
