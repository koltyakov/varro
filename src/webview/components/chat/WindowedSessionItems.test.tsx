import { flush as flushSolid, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import { expect, it } from 'vitest';
import { WindowedSessionItems } from './WindowedSessionItems';

it('bounds mounted rows and retains distant keyboard and action owners', () => {
  const container = document.createElement('div');
  container.className = 'session-list-scroll';
  document.body.append(container);
  const [focused, setFocused] = createSignal(-1);
  const items = Array.from({ length: 2000 }, (_, index) => ({
    key: `session-${index}`,
    sessionId: `session-${index}`,
  }));
  const dispose = render(
    () => (
      <WindowedSessionItems items={items} focusedIndex={focused()} retainedIds={['session-1999']}>
        {(key, index, observe) => (
          <div ref={observe} data-session-id={key}>
            {index()}
          </div>
        )}
      </WindowedSessionItems>
    ),
    container
  );
  flushSolid();
  try {
    expect(container.querySelectorAll('[data-session-id]').length).toBeLessThan(30);
    expect(container.querySelector('[data-session-id="session-1999"]')).not.toBeNull();
    setFocused(1000);
    flushSolid();
    expect(container.querySelector('[data-session-id="session-1000"]')?.textContent).toBe('1000');
    container.scrollTop = 64 * 1500;
    container.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(container.querySelector('[data-session-id="session-1500"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-session-id]').length).toBeLessThan(35);
  } finally {
    dispose();
    flushSolid();
    container.remove();
    flushSolid();
  }
});

it('reorders rows around the focused one without moving it', () => {
  const container = document.createElement('div');
  container.className = 'session-list-scroll';
  document.body.append(container);
  const toItems = (order: string) => [...order].map((key) => ({ key, sessionId: key }));
  const [items, setItems] = createSignal(toItems('abcdef'));
  const dispose = render(
    () => (
      <WindowedSessionItems items={items()} focusedIndex={-1} retainedIds={[]}>
        {(key, _index, observe) => (
          <div ref={observe} data-session-id={key}>
            <button type="button">{key}</button>
          </div>
        )}
      </WindowedSessionItems>
    ),
    container
  );
  flushSolid();
  const moved = new Set<string | undefined>();
  const observer = new MutationObserver(() => {});
  try {
    const row = container.querySelector<HTMLElement>('[data-session-id="d"]')!;
    row.querySelector('button')!.focus();
    observer.observe(container, { childList: true, subtree: true });
    for (const order of ['dabcef', 'fecbad', 'xdy', 'abcdef', 'cdx', 'd']) {
      setItems(toItems(order));
      flushSolid();
      expect(container.textContent).toBe(order);
      for (const record of observer.takeRecords()) {
        for (const node of [...record.addedNodes, ...record.removedNodes])
          if (node instanceof HTMLElement) moved.add(node.dataset.sessionId);
      }
    }
    expect(moved).toContain('a');
    expect(moved).not.toContain('d');
    expect(document.activeElement).toBe(row.querySelector('button'));
  } finally {
    observer.disconnect();
    dispose();
    flushSolid();
    container.remove();
    flushSolid();
  }
});
