import { createMemo, createSignal, onSettled, Show } from 'solid-js';
import { type JSX, Portal } from '@solidjs/web';
import { ariaBoolean } from '../lib/aria';
import { observePopupViewport } from '../lib/popup-position';

export function createListVisibility<T>(
  items: () => T[],
  id: (item: T) => string,
  hiddenIds: () => readonly string[],
  saveHidden: (ids: string[]) => void
) {
  const hidden = createMemo(() => new Set(hiddenIds()));
  const [reveal, setReveal] = createSignal(false);
  const isHidden = (name: string) => hidden().has(name);
  const listed = createMemo(() => items().filter((item) => !isHidden(id(item))));
  const count = () => items().length - listed().length;
  const visible = () => (reveal() ? items() : listed());

  function change(name: string, hide: boolean) {
    if (hide === isHidden(name)) return;
    const next = new Set(hidden());
    if (hide) next.add(name);
    else next.delete(name);
    saveHidden([...next]);
    if (!hide && !items().some((item) => next.has(id(item)))) setReveal(false);
  }

  function emptyMessage(plural: string, shown: number, query: string) {
    if (!visible().length) return `All ${plural} are hidden. Select Show hidden to see them.`;
    if (shown)
      return `No ${plural} match "${query.trim()}". Clear the search or adjust the filters.`;
    if (visible().length < items().length)
      return `Clear Hide disabled or select Show hidden to see more ${plural}.`;
    return `All ${plural} are disabled here. Clear Hide disabled to show them.`;
  }

  function ShowHiddenFilter() {
    return (
      <Show when={count() > 0}>
        <label class="mcp-settings-server-toggle mcp-settings-filter">
          <input
            type="checkbox"
            checked={reveal()}
            onChange={(event) => setReveal(event.currentTarget.checked)}
          />
          <span>Show hidden ({count()})</span>
        </label>
      </Show>
    );
  }

  return { visible, isHidden, change, emptyMessage, ShowHiddenFilter };
}

type RowProps = {
  name: string;
  hidden: boolean;
  unavailable?: string;
  canDelete: boolean;
  deleteLabel: string;
  onShowDefinition: () => void;
  onToggleHidden: () => void;
  onDelete: () => void;
  children: JSX.Element;
};

type Point = { x: number; y: number };

export function IntegrationSettingsRow(props: RowProps) {
  const [menu, setMenu] = createSignal<Point | null>(null);
  let row!: HTMLDivElement;
  let trigger!: HTMLButtonElement;

  function openAtRow() {
    const rect = row.getBoundingClientRect();
    setMenu({ x: rect.left + 22, y: rect.bottom });
  }

  return (
    <>
      <div
        ref={(element) => {
          row = element;
        }}
        class={`mcp-settings-server${props.hidden ? ' is-hidden' : ''}${menu() ? ' is-context-target' : ''}`}
        onContextMenu={(event) => {
          event.preventDefault();
          if (!event.clientX && !event.clientY) openAtRow();
          else setMenu({ x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
          event.preventDefault();
          event.stopPropagation();
          openAtRow();
        }}
      >
        {props.children}
        <button
          ref={(element) => {
            trigger = element;
          }}
          type="button"
          class="mcp-settings-more"
          aria-label={`More actions for ${props.name}`}
          aria-haspopup="menu"
          aria-expanded={ariaBoolean(!!menu())}
          title="More actions"
          onClick={() => {
            if (menu()) setMenu(null);
            else {
              const rect = trigger.getBoundingClientRect();
              setMenu({ x: rect.left, y: rect.bottom });
            }
          }}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <circle cx="3" cy="8" r="1.2" />
            <circle cx="8" cy="8" r="1.2" />
            <circle cx="13" cy="8" r="1.2" />
          </svg>
        </button>
      </div>
      <Show when={menu()} keyed>
        {(point) => (
          <Portal>
            <RowMenu point={point} row={props} trigger={trigger} close={() => setMenu(null)} />
          </Portal>
        )}
      </Show>
    </>
  );
}

function RowMenu(props: {
  point: Point;
  row: RowProps;
  trigger: HTMLButtonElement;
  close: () => void;
}) {
  let menu!: HTMLDivElement;
  const previousFocus = document.activeElement;
  const buttons = () => [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];

  function close() {
    props.close();
    if (previousFocus instanceof HTMLElement) previousFocus.focus({ preventScroll: true });
  }

  function select(action: () => void) {
    if (!props.trigger.isConnected || !menu.isConnected) return;
    close();
    action();
  }

  onSettled(() => {
    const position = () => {
      const { width, height } = menu.getBoundingClientRect();
      const { x, y } = props.point;
      const top = y + height > window.innerHeight - 8 ? y - height : y;
      menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
    };
    position();
    const stop = observePopupViewport(menu, position);
    buttons()[0]?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      if (
        event.type === 'pointerdown' &&
        event.target instanceof Node &&
        props.trigger.contains(event.target)
      )
        return;
      close();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('contextmenu', outside, true);
    window.addEventListener('scroll', outside, true);
    return () => {
      stop();
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('contextmenu', outside, true);
      window.removeEventListener('scroll', outside, true);
    };
  });

  function navigate(event: KeyboardEvent) {
    if (event.key === 'Tab') return close();
    if (!['Escape', 'Home', 'End', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') return close();
    const items = buttons();
    const current = items.findIndex((item) => item === document.activeElement);
    let next = current + (event.key === 'ArrowUp' ? -1 : 1);
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = items.length - 1;
    items[(next + items.length) % items.length]?.focus();
  }

  return (
    <div
      ref={(element) => {
        menu = element;
      }}
      class="models-context-menu mcp-settings-menu"
      role="menu"
      aria-label={`Actions for ${props.row.name}`}
      onKeyDown={navigate}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        tabindex={-1}
        class="models-context-menu-item"
        disabled={!!props.row.unavailable}
        title={props.row.unavailable}
        onClick={() => select(props.row.onShowDefinition)}
      >
        Show definition
      </button>
      <button
        type="button"
        role="menuitem"
        tabindex={-1}
        class="models-context-menu-item"
        onClick={() => select(props.row.onToggleHidden)}
      >
        {props.row.hidden ? 'Show in list' : 'Hide from list'}
      </button>
      <div class="models-context-menu-separator" role="separator" />
      <button
        type="button"
        role="menuitem"
        tabindex={-1}
        class="models-context-menu-item is-destructive"
        disabled={!!props.row.unavailable || !props.row.canDelete}
        title={
          props.row.unavailable ??
          (!props.row.canDelete ? 'Settings are not ready to edit.' : undefined)
        }
        onClick={() => select(props.row.onDelete)}
      >
        {props.row.deleteLabel}
      </button>
    </div>
  );
}
