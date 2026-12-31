import type { JSX } from '@solidjs/web';
import { Show } from 'solid-js';
import { navArrowRightIcon } from '../lib/ui-icons';
import { UiIcon } from './UiIcon';

export type ServiceTone = 'waiting' | 'warning' | 'error' | 'success';

export function ServiceSymbol(props: { icon: string; tone?: ServiceTone }) {
  return (
    <span class="service-symbol" data-tone={props.tone} aria-hidden="true">
      <UiIcon source={props.icon} width="var(--service-icon-size, 20px)" />
    </span>
  );
}

export function ServiceHeading(props: {
  id?: string;
  icon?: string;
  tone?: ServiceTone;
  title: string;
  description?: JSX.Element;
  action?: JSX.Element;
  live?: boolean;
}) {
  return (
    <div class="server-status-heading">
      <div class="service-heading-row">
        <h2 id={props.id} aria-live={props.live ? 'polite' : undefined}>
          <Show when={props.icon}>
            {(icon) => <ServiceSymbol icon={icon()} tone={props.tone} />}
          </Show>
          <span class="service-title">{props.title}</span>
        </h2>
        {props.action}
      </div>
      <Show when={props.description !== undefined}>
        <p
          class="whitespace-pre-line"
          id={props.id && `${props.id}-description`}
          aria-live={props.live ? 'polite' : undefined}
          aria-atomic={props.live ? 'true' : undefined}
        >
          {props.description}
        </p>
      </Show>
    </div>
  );
}

export function ServiceAction(props: {
  icon?: string;
  children: JSX.Element;
  variant?: 'primary' | 'secondary' | 'link';
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      class={
        props.variant === 'link'
          ? 'setup-link'
          : props.variant === 'secondary'
            ? 'server-status-secondary-button'
            : 'server-status-action-button'
      }
      onClick={() => props.onClick()}
    >
      <Show when={props.icon}>{(icon) => <UiIcon source={icon()} width={16} height={16} />}</Show>
      <span>{props.children}</span>
    </button>
  );
}

export function ServiceActivity(props: { children: JSX.Element; quiet?: boolean }) {
  return (
    <p class="service-activity" role={props.quiet ? undefined : 'status'}>
      <span class="service-spinner motion-safe:animate-spin" aria-hidden="true" />
      {props.children}
    </p>
  );
}

export function ServiceDots(props: { compact?: boolean }) {
  return (
    <span class={props.compact ? 'service-dots' : 'flex items-center gap-[8px]'} aria-hidden="true">
      <span class="loading-dot" />
      <span class="loading-dot" style={{ 'animation-delay': '0.3s' }} />
      <span class="loading-dot" style={{ 'animation-delay': '0.6s' }} />
    </span>
  );
}

/** Dots centered in the view, with optional content above and below that cannot move them. */
export function ServiceLoading(props: {
  above?: JSX.Element;
  children?: JSX.Element;
  ariaLabel?: string;
}) {
  return (
    <div class="service-loading" role="status" aria-label={props.ariaLabel}>
      <div class="service-loading-side is-above">{props.above}</div>
      <ServiceDots />
      <div class="service-loading-side">{props.children}</div>
    </div>
  );
}

export function ServiceDetails(props: { label?: string; message: string }) {
  return (
    <details>
      <summary>
        <UiIcon source={navArrowRightIcon} width={15} height={15} />
        {props.label ?? 'Technical details'}
      </summary>
      <pre class="server-status-reason">{props.message}</pre>
    </details>
  );
}
