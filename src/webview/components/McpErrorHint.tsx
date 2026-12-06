import { warningCircleIcon } from '../lib/ui-icons';
import { Tooltip } from './Tooltip';
import { UiIcon } from './UiIcon';

/** A compact MCP problem marker whose message appears on hover or focus. */
export function McpErrorHint(props: {
  message: string;
  tone?: 'error' | 'warning';
  /** Reachable by Tab when the message is not already part of another control's label. */
  focusable?: boolean;
}) {
  return (
    <Tooltip content={props.message} delay={200}>
      <span
        class={`mcp-error-hint is-${props.tone ?? 'error'}`}
        role="img"
        aria-label={props.message}
        tabindex={props.focusable ? 0 : undefined}
      >
        <UiIcon source={warningCircleIcon} width={13} height={13} aria-hidden="true" />
      </span>
    </Tooltip>
  );
}
