import { Notice } from './Notice';

/** Explains settings Varro cannot change because it is only attached to the server. */
export function ServerManagedNotice(props: { title: string }) {
  return (
    <Notice tone="info" title={props.title}>
      <p>
        Varro is only connected to this server and cannot open its config files. Edit{' '}
        <code>opencode.json</code> on the server host or inside its container.
      </p>
    </Notice>
  );
}
