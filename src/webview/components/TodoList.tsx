import { For, Show, createEffect, createSignal, onCleanup, onSettled, untrack } from 'solid-js';
import { ariaBoolean } from '../lib/aria';
import { defaultAppState } from '../lib/state';
import { prepareForTodoCollapse } from '../lib/message-list-layout';
import { STORAGE_KEYS, readStored, writeStored } from '../lib/state-storage';
import { navArrowDownIcon } from '../lib/ui-icons';
import type { NormalizedTodo } from '../types';
import { Tooltip } from './Tooltip';
import { UiIcon } from './UiIcon';

const todos = () => defaultAppState.state.todos;
const hydratingSession = () => defaultAppState.state.messagesLoading;
const TODO_LIST_CHAT_SHARE = 0.28;
const MIN_TODO_LIST_HEIGHT = 52;
// List padding plus five single-line todo rows and their gaps.
const MAX_TODO_LIST_HEIGHT = 117;
const DEFAULT_TODO_LIST_HEIGHT = MAX_TODO_LIST_HEIGHT;
const MIN_CHAT_VIEW_HEIGHT = 140;
const MIN_CHAT_VIEW_SHARE = 0.4;

export function TodoList(
  props: {
    /** Whether todos are new progress in a session already shown without them. Defaults to true. */
    animateEntrance?: boolean;
  } = {}
) {
  const completed = () => todos().filter((todo) => isResolvedTodoStatus(todo.status)).length;
  const total = () => todos().length;
  const progress = () => (total() > 0 ? (completed() / total()) * 100 : 0);
  const allDone = () => total() > 0 && completed() === total();
  const inProgressTodos = () => todos().filter((todo) => todo.status === 'in_progress');
  const [activeTodoIndex, setActiveTodoIndex] = createSignal(0);
  const activeTodo = () => {
    const running = inProgressTodos();
    return (
      running[activeTodoIndex() % running.length] ||
      todos().find((todo) => !isResolvedTodoStatus(todo.status))
    );
  };
  const activeTodoDots = () => {
    const count = inProgressTodos().length || (activeTodo() ? 1 : 0);
    if (count === 0) return [];

    const gap = Math.min(1, 4 / count);
    const diameter = Math.min(3, (14 - gap * (count - 1)) / count);
    const firstCenter = (14 - (diameter * count + gap * (count - 1))) / 2 + diameter / 2;
    return Array.from({ length: count }, (_, index) => ({
      center: firstCenter + index * (diameter + gap),
      radius: diameter / 2,
    }));
  };
  // Initial state only: the effect below applies automatic collapse changes after mount.
  const [collapsed, setCollapsed] = createSignal(
    untrack(() => allDone() || readStored<boolean>(STORAGE_KEYS.todoListCollapsed) === true)
  );
  // Todos restored while a session opens are existing state, not new progress, so they
  // appear with the transcript instead of replaying the entrance animation.
  const animateEntrance = untrack(() => props.animateEntrance !== false && !hydratingSession());
  const [listMaxHeight, setListMaxHeight] = createSignal(DEFAULT_TODO_LIST_HEIGHT);
  const [listScrollable, setListScrollable] = createSignal(false);
  let blockRef: HTMLDivElement | undefined;
  let listRef: HTMLUListElement | undefined;
  let activeTodoTextRef: HTMLSpanElement | undefined;
  let manuallyExpanded = false;
  const [activeTodoTruncated, setActiveTodoTruncated] = createSignal(false);

  const updateActiveTodoTruncation = () => {
    setActiveTodoTruncated(
      !!activeTodoTextRef && activeTodoTextRef.scrollWidth > activeTodoTextRef.clientWidth
    );
  };

  const setAutomaticCollapsed = (nextCollapsed: boolean) => {
    if (nextCollapsed && !untrack(collapsed) && listRef?.isConnected) {
      prepareForTodoCollapse(listRef);
    }
    manuallyExpanded = false;
    setCollapsed(nextCollapsed);
  };

  onCleanup(() => {
    if (blockRef?.isConnected) prepareForTodoCollapse(blockRef);
  });

  createEffect(
    () => ({ runningCount: inProgressTodos().length, collapsed: collapsed() }),
    ({ runningCount, collapsed: isCollapsed }) => {
      const cleanups: Array<() => void> = [];

      if (!isCollapsed || runningCount <= 1) {
        setActiveTodoIndex(0);
        return () => {
          for (const cleanup of cleanups.toReversed()) cleanup();
        };
      }

      setActiveTodoIndex(0);
      const interval = window.setInterval(() => {
        setActiveTodoIndex((index) => (index + 1) % runningCount);
      }, 5_000);
      cleanups.push(() => window.clearInterval(interval));

      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }
  );

  createEffect(
    () => activeTodo()?.id,
    () => {
      setActiveTodoTruncated(false);
    }
  );

  createEffect(
    () => ({
      ids: todos().map((todo) => todo.id),
      nextUserMessageCount: userMessageCount(),
      nextAllDone: allDone(),
    }),
    ({ ids, nextUserMessageCount, nextAllDone }, previous) => {
      // The first run is the mounted state, which the initial collapsed value already reflects.
      if (!previous) return;
      const previousTodoIds = new Set(previous.ids);
      const hasNewTodo = ids.some((id) => !previousTodoIds.has(id));

      if (nextAllDone && !previous.nextAllDone) {
        setAutomaticCollapsed(true);
      } else if (hasNewTodo) {
        setAutomaticCollapsed(readStored<boolean>(STORAGE_KEYS.todoListCollapsed) === true);
      } else if (nextUserMessageCount > previous.nextUserMessageCount && nextAllDone) {
        setAutomaticCollapsed(true);
      }
    }
  );

  createEffect(
    () => ({ activeTodoId: activeTodo()?.id, collapsed: collapsed() }),
    ({ activeTodoId, collapsed: isCollapsed }) => {
      if (!activeTodoId || isCollapsed) return;

      queueMicrotask(() => {
        if (collapsed() || activeTodo()?.id !== activeTodoId) return;
        const activeItem = Array.from(listRef?.children || []).find(
          // SAFETY: The surrounding shape or discriminator check establishes the HTMLElement contract used below.
          (item) => (item as HTMLElement).dataset.todoId === activeTodoId
        );
        activeItem?.scrollIntoView?.({ block: 'nearest' });
      });
    }
  );

  createEffect(
    () => [todos(), listMaxHeight(), collapsed()],
    () => {
      queueMicrotask(() => {
        setListScrollable(!!listRef && listRef.scrollHeight > listRef.clientHeight + 1);
      });
    }
  );

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const chatShell = blockRef?.closest<HTMLElement>('.chat-main-column-shell');
    const chatView = chatShell?.querySelector<HTMLElement>('.interactive-list');
    if (!chatShell)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };

    let previousChatShellHeight = chatShell.clientHeight;
    let previousChatViewHeight = chatView?.clientHeight ?? 0;
    const updateAvailableSpace = () => {
      const chatShellHeight = chatShell.clientHeight;
      if (chatShellHeight > 0) {
        setListMaxHeight(
          Math.min(
            MAX_TODO_LIST_HEIGHT,
            Math.max(MIN_TODO_LIST_HEIGHT, Math.floor(chatShellHeight * TODO_LIST_CHAT_SHARE))
          )
        );
      }

      if (
        !collapsed() &&
        !manuallyExpanded &&
        chatView &&
        hasLimitedChatRoom(chatShellHeight, chatView.clientHeight)
      ) {
        setAutomaticCollapsed(true);
      }
    };

    updateAvailableSpace();
    if (globalThis.ResizeObserver === undefined)
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };

    const observer = new ResizeObserver((entries) => {
      const shellEntry = entries.find((entry) => entry.target === chatShell);
      const viewEntry = chatView ? entries.find((entry) => entry.target === chatView) : undefined;
      const chatShellHeight = shellEntry?.borderBoxSize?.[0]?.blockSize ?? chatShell.clientHeight;
      const chatViewHeight = chatView
        ? (viewEntry?.borderBoxSize?.[0]?.blockSize ?? chatView.clientHeight)
        : 0;
      if (
        chatShellHeight === previousChatShellHeight &&
        chatViewHeight === previousChatViewHeight
      ) {
        return;
      }
      if (chatShellHeight !== previousChatShellHeight) {
        manuallyExpanded = false;
        previousChatShellHeight = chatShellHeight;
      }
      previousChatViewHeight = chatViewHeight;
      updateAvailableSpace();
    });
    observer.observe(chatShell);
    if (chatView) observer.observe(chatView);
    cleanups.push(() => observer.disconnect());

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  const toggleCollapsed = () => {
    const nextCollapsed = !collapsed();
    manuallyExpanded = !nextCollapsed;
    if (nextCollapsed && activeTodo()) {
      writeStored(STORAGE_KEYS.todoListCollapsed, true);
    } else if (!nextCollapsed) {
      writeStored(STORAGE_KEYS.todoListCollapsed, null);
    }
    setCollapsed(nextCollapsed);
  };

  return (
    <div
      class={`todo-block${animateEntrance ? ' animate-fade-in' : ''}${hydratingSession() ? ' is-hydrating' : ''}`}
      ref={(element) => {
        blockRef = element;
      }}
    >
      <button
        type="button"
        class="todo-block-header"
        onClick={toggleCollapsed}
        aria-expanded={ariaBoolean(!collapsed())}
      >
        <UiIcon
          source={navArrowDownIcon}
          class={`todo-block-chevron ${collapsed() ? 'collapsed' : ''}`}
          width={11}
          height={11}
        />
        <span class="todo-block-title">Todos</span>
        <span class="todo-block-count">
          {completed()}
          <span class="todo-block-count-sep">/</span>
          {total()}
        </span>
        <Show when={collapsed() && activeTodo()}>
          {(todo) => (
            <Tooltip content={todo().content} disabled={!activeTodoTruncated()}>
              <span
                class="todo-block-active"
                onMouseEnter={updateActiveTodoTruncation}
                onFocusIn={updateActiveTodoTruncation}
              >
                <svg class="todo-block-active-indicators" viewBox="0 0 6 14" aria-hidden="true">
                  <For each={activeTodoDots()}>
                    {(dot, index) => (
                      <circle
                        class={`todo-block-active-dot ${index() === activeTodoIndex() ? 'is-current' : ''}`}
                        cx="3"
                        cy={dot.center}
                        r={dot.radius}
                        fill="currentColor"
                      />
                    )}
                  </For>
                </svg>
                <span
                  class="todo-block-active-text"
                  ref={(element) => {
                    activeTodoTextRef = element;
                  }}
                >
                  {todo().content}
                </span>
              </span>
            </Tooltip>
          )}
        </Show>
        <div
          class="todo-block-progress"
          role="progressbar"
          aria-valuenow={completed()}
          aria-valuemin={0}
          aria-valuemax={total()}
          aria-label={`${completed()} of ${total()} todos completed`}
        >
          <div
            class={`todo-block-progress-fill ${allDone() ? 'is-complete' : ''}`}
            style={{ width: `${progress()}%` }}
          />
        </div>
      </button>
      {!collapsed() && (
        <ul
          class="todo-block-list"
          tabindex={listScrollable() ? 0 : undefined}
          ref={(element) => {
            listRef = element;
          }}
          style={{ 'max-height': `${listMaxHeight()}px` }}
        >
          <For each={todos()}>{(todo) => <TodoItem todo={todo} />}</For>
        </ul>
      )}
    </div>
  );
}

function TodoItem(props: { todo: NormalizedTodo }) {
  let textRef: HTMLSpanElement | undefined;
  const [truncated, setTruncated] = createSignal(false);
  const updateTruncation = () => {
    setTruncated(!!textRef && textRef.scrollWidth > textRef.clientWidth);
  };
  const icon = () => {
    switch (props.todo.status) {
      case 'completed':
        return (
          <svg class="h-3.5 w-3.5 text-vscode-success" viewBox="0 0 16 16" fill="currentColor">
            <circle cx="8" cy="8" r="6.5" />
            <path
              d="M5 8.25l2.25 2.25L11 6.5"
              fill="none"
              stroke="var(--vscode-button-foreground, #ffffff)"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        );
      case 'cancelled':
      case 'canceled':
        return (
          <svg class="h-3.5 w-3.5 text-vscode-muted/70" viewBox="0 0 16 16" fill="none">
            <circle cx="8" cy="8" r="5.75" stroke="currentColor" stroke-width="1.25" />
            <path
              d="M5.5 5.5l5 5m0-5l-5 5"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
            />
          </svg>
        );
      case 'in_progress':
        return (
          <svg class="h-3.5 w-3.5 text-vscode-accent" viewBox="0 0 16 16">
            <circle
              cx="8"
              cy="8"
              r="6.25"
              fill="none"
              stroke="currentColor"
              stroke-width="1.25"
              opacity="0.45"
            />
            <circle cx="8" cy="8" r="3" fill="currentColor" />
          </svg>
        );
      default:
        return (
          <svg
            class="h-3.5 w-3.5 text-vscode-muted/60"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.25"
          >
            <circle cx="8" cy="8" r="5.5" opacity="0.55" />
          </svg>
        );
    }
  };

  const statusLabel = () => {
    switch (props.todo.status) {
      case 'completed':
        return 'completed';
      case 'in_progress':
        return 'in progress';
      case 'cancelled':
      case 'canceled':
        return 'cancelled';
      default:
        return 'pending';
    }
  };
  return (
    <Tooltip content={props.todo.content} disabled={!truncated()}>
      <li
        class={`todo-block-item status-${props.todo.status}`}
        data-todo-id={props.todo.id}
        onMouseEnter={updateTruncation}
        onFocusIn={updateTruncation}
      >
        <span class="todo-block-item-icon" role="img" aria-label={statusLabel()}>
          {icon()}
        </span>
        <span
          class="todo-block-item-text"
          ref={(element) => {
            textRef = element;
          }}
        >
          {props.todo.content}
        </span>
      </li>
    </Tooltip>
  );
}

export function isResolvedTodoStatus(status: string) {
  return status === 'completed' || status === 'cancelled' || status === 'canceled';
}

function userMessageCount() {
  return defaultAppState.state.messages.filter((message) => message.info.role === 'user').length;
}

function hasLimitedChatRoom(chatShellHeight: number, chatViewHeight: number) {
  if (chatShellHeight <= 0 || chatViewHeight <= 0) return false;
  return (
    chatViewHeight < MIN_CHAT_VIEW_HEIGHT || chatViewHeight / chatShellHeight < MIN_CHAT_VIEW_SHARE
  );
}
