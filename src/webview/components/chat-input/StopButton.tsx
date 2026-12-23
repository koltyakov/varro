import { Tooltip } from '../Tooltip';

export function StopButton(props: { onStop: () => void; stopping?: boolean }) {
  const label = () => (props.stopping ? 'Stopping…' : 'Stop');
  return (
    <Tooltip content={label()}>
      <button
        class="toolbar-picker stop-button icon-only"
        disabled={props.stopping}
        onClick={props.onStop}
        aria-label={label()}
      >
        {props.stopping ? (
          '…'
        ) : (
          <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor">
            <rect x="3" y="3" width="10" height="10" rx="1.5" />
          </svg>
        )}
      </button>
    </Tooltip>
  );
}
