import { infoCircleIcon } from '../lib/ui-icons';
import { UiIcon } from './UiIcon';

/** Explains settings Varro cannot change because it is only attached to the server. */
export function ServerManagedNotice(props: { title: string }) {
  return (
    <div class="settings-notice" role="note">
      <UiIcon source={infoCircleIcon} width={14} height={14} />
      <div class="settings-notice-copy">
        <strong>{props.title}</strong>
        <p>
          Varro is only connected to this server and cannot open its config files. Edit{' '}
          <code>opencode.json</code> on the server host or inside its container.
        </p>
      </div>
    </div>
  );
}
