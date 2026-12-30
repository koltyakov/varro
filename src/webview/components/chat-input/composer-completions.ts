import type { Accessor, Setter } from 'solid-js';
import { createEffect, createMemo, createSignal, onCleanup, untrack } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { scoreCompletionMatch } from '../../../shared/completion-score';
import type {
  EditorDiagnostic,
  WorkspaceProblemsSnapshot,
  DroppedFile,
  DatabaseTableReference,
  ExtensionMessage,
} from '../../../shared/protocol';
import {
  cloneInlineProblems,
  problemReferenceMarker,
  uniqueProblems,
  attachedProblemKeys,
} from '../../lib/editor-problems';
import { state, inputText, setState, setInputText, addContextFile } from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import { client } from '../../lib/client';
import type { Command, Session } from '../../types';
import { getNewChatDraftGeneration } from '../../lib/new-chat-draft';
import { showSessionActionFeedback } from '../chat/SessionActionFeedback';
import { showComposerNotice } from './ComposerNotice';
import {
  type MentionCompletionSource,
  SKILLS_COMMAND_NAME,
  PROBLEMS_COMMAND_NAME,
  getProblemCompletionItems,
  applySlashCompletion,
  getActiveCompletion,
  getCompletionSelection,
  getMentionCompletionItems,
  getMentionInsertionTrailingSpace,
  getSessionCompletionItems,
  normalizeSessionLookupQuery,
  shouldRequestMentionFileSearch,
} from './completion';
import type { createComposerAttachments } from './composer-attachments';
import { getFileSearchScopeKey, createAttachmentID } from './composer-context';
import type { createComposerCommands } from './composer-commands';
import { SESSION_COMMANDS } from './slash-commands';

// These built-ins can run on submission even when the picker has no entry for them.
const DIRECT_COMMANDS = new Set([
  ...SESSION_COMMANDS,
  'diagnostics',
  'init',
  'thinking',
  'reasoning',
]);

interface CompletionOptions {
  attachments: Pick<
    ReturnType<typeof createComposerAttachments>,
    'rememberSessionReference' | 'inlineChips'
  >;
  commands: Pick<
    ReturnType<typeof createComposerCommands>,
    'slashCommands' | 'runSlashCommand' | 'resolveCommandName' | 'needsConversation'
  >;
  isPastedPath: (text: string) => boolean;
  readonly richEditorRef: HTMLDivElement | undefined;
  composerSessionId: () => string | null;
  isFocused: Accessor<boolean>;
  caretPosition: Accessor<number>;
  setCaretPosition: Setter<number>;
  pendingTableAttachments: Map<
    string,
    {
      sessionId: string | null;
      scope: string;
      generation: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
  setPendingTableCount: Setter<number>;
  pendingProblems: Accessor<boolean>;
  setPendingProblems: Setter<boolean>;
  problemsRequest: AbortController | undefined;
  completionIndex: Accessor<number>;
  setCompletionIndex: Setter<number>;
  setFileSearchResults: Setter<DroppedFile[]>;
  setTableSearchResults: Setter<DatabaseTableReference[]>;
  suppressCompletion: Accessor<boolean>;
  setSuppressCompletion: Setter<boolean>;
  mentionCompletionSource: Accessor<MentionCompletionSource>;
  skillCommands: Accessor<Command[]>;
}
export function createComposerCompletions(options: CompletionOptions) {
  const {
    composerSessionId,
    isFocused,
    caretPosition,
    setCaretPosition,
    pendingTableAttachments,
    setPendingTableCount,
    pendingProblems,
    setPendingProblems,
    completionIndex,
    setCompletionIndex,
    setFileSearchResults,
    setTableSearchResults,
    suppressCompletion,
    setSuppressCompletion,
    mentionCompletionSource,
    skillCommands,
  } = options;
  const { rememberSessionReference, inlineChips } = options.attachments;
  const { slashCommands, runSlashCommand, resolveCommandName, needsConversation } =
    options.commands;

  const [workspaceProblems, setWorkspaceProblems] = createSignal<WorkspaceProblemsSnapshot | null>(
    null
  );
  const [problemsError, setProblemsError] = createSignal<string | null>(null);
  const [sessionSearchResults, setSessionSearchResults] = createSignal<Session[]>([]);
  const [showFileSearchHint, setShowFileSearchHint] = createSignal(false);
  let latestFileSearchRequestId = 0;
  let latestFileSearchQuery = '';
  let latestFileSearchScope = untrack(getFileSearchScopeKey);
  let fileSearchTimer: ReturnType<typeof setTimeout> | null = null;
  let sessionSearchTimer: ReturnType<typeof setTimeout> | null = null;
  let sessionSearchAbortController: AbortController | undefined;
  const skillSlashCompletionEntries = createMemo(() =>
    skillCommands().map((command) => ({
      item: {
        name: command.name,
        aliases: [],
        description: command.description || command.template,
        acceptsArguments: true,
        action: () => {},
        key: `skill:${command.name}`,
        type: 'slash' as const,
        source: 'skill' as const,
      },
      name: command.name.toLowerCase(),
      description: (command.description || command.template).toLowerCase(),
      hints: (command.hints || []).map((hint) => hint.toLowerCase()),
    }))
  );
  // Only suggestions leave out hidden skills; one typed by its full name still runs.
  const suggestedSkillEntries = createMemo(() =>
    skillSlashCompletionEntries().filter((entry) => !state.hiddenSkills.includes(entry.item.name))
  );
  const recognizedSlashCommandNames = createMemo(
    () =>
      new Set([
        ...DIRECT_COMMANDS,
        ...slashCommands().flatMap((command) => [command.name.toLowerCase(), ...command.aliases]),
        ...skillSlashCompletionEntries().map((entry) => entry.name),
      ])
  );
  const slashCompletionEntries = createMemo(() =>
    slashCommands()
      .filter((command) => command.source !== 'skill')
      .map((command) => ({
        item: {
          ...command,
          key: `slash:${command.name}`,
          type: 'slash' as const,
        },
        name: command.name.toLowerCase(),
        description: command.description.toLowerCase(),
      }))
  );
  const nestedCommandNames = createMemo(() =>
    slashCompletionEntries()
      .map((entry) => entry.name)
      .filter((name) => name.includes('/'))
  );

  const commandArgumentHint = createMemo(() => {
    const match = /^[ \t]*\/(\S+)([ \t]*)$/.exec(inputText());
    if (!match || options.isPastedPath(inputText())) return '';
    const name = resolveCommandName(match[1]!);
    if (!name) return '';
    const selectedCommand = slashCommands().find(
      (command) => command.name === name || command.aliases.includes(name)
    );
    const hint = selectedCommand?.argumentHint;
    return hint ? `${match[2] ? '' : ' '}${hint}` : '';
  });

  const activeCompletion = createMemo(() => {
    const fallbackCursor = caretPosition();
    const text = inputText();
    const completion = getActiveCompletion(text, fallbackCursor, nestedCommandNames());
    if (completion?.type === 'slash' && completion.start === 0 && options.isPastedPath(text)) {
      return null;
    }
    if (
      completion?.type === 'mention' &&
      inlineChips().some(
        (chip) =>
          chip.type === 'mention-file' &&
          text.startsWith(chip.textMarker, completion.start) &&
          fallbackCursor <= completion.start + chip.textMarker.length
      )
    ) {
      return null;
    }
    return completion;
  });

  createEffect(
    () => [activeCompletion(), getFileSearchScopeKey()] as const,
    ([completion, fileSearchScope]) => {
      if (fileSearchScope !== latestFileSearchScope) {
        latestFileSearchScope = fileSearchScope;
        latestFileSearchRequestId += 1;
        latestFileSearchQuery = '';
        setFileSearchResults([]);
        setTableSearchResults([]);
      }
      if (completion?.type !== 'mention') {
        if (fileSearchTimer) {
          clearTimeout(fileSearchTimer);
          fileSearchTimer = null;
        }
        latestFileSearchQuery = '';
        setFileSearchResults([]);
        setShowFileSearchHint(false);
        setTableSearchResults([]);
        return;
      }

      const rawQuery = completion.query.trim();

      setShowFileSearchHint(rawQuery.length === 0);

      if (!rawQuery) {
        if (fileSearchTimer) {
          clearTimeout(fileSearchTimer);
          fileSearchTimer = null;
        }
        latestFileSearchQuery = '';
        setFileSearchResults([]);
        setTableSearchResults([]);
        return;
      }

      if (!shouldRequestMentionFileSearch(latestFileSearchQuery, rawQuery)) return;

      latestFileSearchRequestId += 1;
      const requestId = latestFileSearchRequestId;
      latestFileSearchQuery = rawQuery;
      if (fileSearchTimer) clearTimeout(fileSearchTimer);
      fileSearchTimer = setTimeout(() => {
        fileSearchTimer = null;
        postMessage({
          type: 'files/search',
          payload: { requestId, query: rawQuery, limit: 12 },
        });
      }, 120);
    }
  );

  createEffect(
    () => {
      const completion = activeCompletion();
      if (completion?.type !== 'session') return;

      const query = normalizeSessionLookupQuery(completion.query);
      const exactSessionId =
        /^sessions?:/i.test(completion.query.trim()) || /^ses_[a-z0-9]+$/i.test(query)
          ? query
          : null;
      const currentSessionId = composerSessionId();
      const localResults = state.sessions.filter((session) => {
        if (session.id === currentSessionId || session.parentID) return false;
        if (!query) return true;
        return (
          session.id.toLowerCase().includes(query) || session.title.toLowerCase().includes(query)
        );
      });
      return { query, currentSessionId, exactSessionId, localResults };
    },
    (search) => {
      sessionSearchAbortController?.abort();
      sessionSearchAbortController = undefined;
      if (sessionSearchTimer) {
        clearTimeout(sessionSearchTimer);
        sessionSearchTimer = null;
      }
      if (!search) {
        setSessionSearchResults([]);
        return;
      }
      const { query, currentSessionId, exactSessionId, localResults } = search;
      setSessionSearchResults(localResults.slice(0, 30));

      sessionSearchTimer = setTimeout(
        () => {
          sessionSearchTimer = null;
          const controller = new AbortController();
          sessionSearchAbortController = controller;
          const listRequest = client.session
            .list({
              limit: 30,
              search: query ? query : undefined,
              roots: true,
              signal: controller.signal,
            })
            .catch(() => null);
          void listRequest.then((page) => {
            if (controller.signal.aborted) return;
            const sessions = page ? [...(Array.isArray(page) ? page : page.items)] : [];
            const exactSession = exactSessionId
              ? sessions.find((session) => session.id.toLowerCase() === exactSessionId)
              : undefined;
            if (exactSession) sessions.unshift(exactSession);
            const seen = new Set<string>();
            const results = sessions.filter((session) => {
              if (session.id === currentSessionId || seen.has(session.id)) return false;
              seen.add(session.id);
              return true;
            });
            if (results.length > 0 || page) setSessionSearchResults(results.slice(0, 30));
          });
        },
        query ? 120 : 0
      );
    }
  );

  onCleanup(() => {
    if (sessionSearchTimer) clearTimeout(sessionSearchTimer);
    sessionSearchAbortController?.abort();
  });

  const mentionCompletions = createMemo(() => {
    const completion = activeCompletion();
    if (completion?.type !== 'mention') return [];

    return getMentionCompletionItems({
      rawQuery: completion.query.trim(),
      source: mentionCompletionSource(),
      meta: { showFileSearchHint: showFileSearchHint() },
    });
  });

  const sessionCompletions = createMemo(() => {
    if (activeCompletion()?.type !== 'session') return [];
    return getSessionCompletionItems(
      sessionSearchResults(),
      state.editorContext.workspaceFolders ?? []
    );
  });

  const problemsPickerScope = createMemo(() => {
    const completion = activeCompletion();
    return state.autoAttachProblems &&
      completion?.type === 'slash' &&
      completion.query.toLowerCase().startsWith(`${PROBLEMS_COMMAND_NAME} `)
      ? JSON.stringify([getFileSearchScopeKey(), composerSessionId(), getNewChatDraftGeneration()])
      : null;
  });
  createEffect(problemsPickerScope, (scope) => {
    options.problemsRequest?.abort();
    options.problemsRequest = undefined;
    setPendingProblems(false);
    setWorkspaceProblems(null);
    setProblemsError(null);
    if (scope) untrack(() => void requestWorkspaceProblems());
  });

  const selectedProblemKeys = createMemo(() =>
    attachedProblemKeys(
      inputText(),
      state.inlineProblems,
      state.attachedDiagnostics?.diagnostics ?? []
    )
  );

  const slashCompletions = createMemo(() => {
    const completion = activeCompletion();
    if (completion?.type !== 'slash') return [];

    const query = completion.query.toLowerCase();
    if (query.startsWith(`${PROBLEMS_COMMAND_NAME} `)) {
      return getProblemCompletionItems(
        workspaceProblems(),
        query.slice(PROBLEMS_COMMAND_NAME.length + 1),
        state.editorContext.workspacePath,
        selectedProblemKeys()
      );
    }
    // Leading skills become slash commands. Inline skills are just references.
    const availableSkills = () =>
      suggestedSkillEntries().filter(
        (entry) => completion.start > 0 || !needsConversation(entry.name)
      );
    if (query.startsWith(`${SKILLS_COMMAND_NAME} `)) {
      const skillQuery = query.slice(SKILLS_COMMAND_NAME.length + 1).trim();
      return availableSkills()
        .filter((entry) => {
          if (!skillQuery) return true;
          return (
            entry.name.includes(skillQuery) ||
            entry.description.includes(skillQuery) ||
            entry.hints.some((hint) => hint.includes(skillQuery))
          );
        })
        .map((entry) => entry.item);
    }

    const commands = slashCompletionEntries().filter(
      (entry) =>
        completion.start === 0 ||
        entry.name === SKILLS_COMMAND_NAME ||
        entry.name === PROBLEMS_COMMAND_NAME
    );
    if (!query) return commands.map((entry) => entry.item);

    if (completion.start === 0) {
      if (
        DIRECT_COMMANDS.has(query) &&
        !commands.some((entry) => entry.name === query || entry.item.aliases.includes(query))
      ) {
        return [];
      }
      if (resolveCommandName(completion.query) === null) return [];
    }

    const nested = query.includes('/');
    const entries = nested ? commands : [...commands, ...availableSkills()];
    return entries
      .map((entry) => {
        let score = scoreCompletionMatch(entry.name, query);
        if (!nested) {
          for (const alias of entry.item.aliases) {
            score = Math.max(score, scoreCompletionMatch(alias.toLowerCase(), query));
          }
          // Keep description and hint lookups literal and below all name matches.
          if (
            !score &&
            (entry.description.includes(query) ||
              ('hints' in entry && entry.hints.some((hint) => hint.includes(query))))
          ) {
            score = 1;
          }
        }
        return { item: entry.item, score };
      })
      .filter((match) => match.score > 0)
      .toSorted(
        (a, b) =>
          b.score - a.score ||
          Number(b.item.name === completion.query) - Number(a.item.name === completion.query)
      )
      .map((match) => match.item);
  });

  const composerCompletions = createMemo(() => {
    const completion = activeCompletion();
    if (!completion) return [];
    if (completion.type === 'slash') return slashCompletions();
    if (completion.type === 'skill') {
      const query = completion.query.toLowerCase();
      return suggestedSkillEntries()
        .filter(
          (entry) =>
            !query ||
            entry.name.includes(query) ||
            entry.description.includes(query) ||
            entry.hints.some((hint) => hint.includes(query))
        )
        .map((entry) => ({ ...entry.item, type: 'skill' as const }));
    }
    return completion.type === 'session' ? sessionCompletions() : mentionCompletions();
  });

  const completionHeader = createMemo(() => {
    if (problemsPickerScope()) return 'Problems';
    const completion = activeCompletion();
    if (completion?.type === 'skill') return 'Skills';
    if (completion?.type === 'session') return undefined;
    if (showFileSearchHint()) return 'Type to search workspace files';
    if (
      completion?.type === 'slash' &&
      completion.query.toLowerCase().startsWith(`${SKILLS_COMMAND_NAME} `)
    ) {
      return 'Skills';
    }
    return undefined;
  });

  const completionEmptyMessage = createMemo(() => {
    if (!problemsPickerScope()) return undefined;
    if (pendingProblems()) return 'Loading problems…';
    if (problemsError()) return problemsError()!;
    if (!workspaceProblems()?.total) return 'No problems in this workspace';
    if (
      getProblemCompletionItems(
        workspaceProblems(),
        '',
        state.editorContext.workspacePath,
        selectedProblemKeys()
      ).length === 0
    )
      return 'All problems already added to context';
    return slashCompletions().length === 0 ? 'No matching problems' : undefined;
  });

  createEffect(
    () => {
      const completion = activeCompletion();
      if (!problemsPickerScope() || completion?.type !== 'slash') return;
      const searching = completion.query.slice(PROBLEMS_COMMAND_NAME.length + 1).trim().length > 0;
      const items = slashCompletions();
      const match = searching
        ? items.findIndex((item) => item.type === 'problems' && item.diagnostic !== null)
        : 0;
      return Math.max(0, match);
    },
    (index) => {
      if (index !== undefined) setCompletionIndex(index);
    }
  );

  const showCompletionMenu = () => {
    if (suppressCompletion()) return false;
    const completion = activeCompletion();
    if (!completion) return false;
    return (
      composerCompletions().length > 0 ||
      !!problemsPickerScope() ||
      (completion.type === 'mention' && showFileSearchHint()) ||
      completion.type === 'session'
    );
  };

  const showMentionCompletionMenu = createMemo(
    () =>
      isFocused() &&
      (activeCompletion()?.type === 'mention' || activeCompletion()?.type === 'session') &&
      showCompletionMenu()
  );

  function moveCompletionSelection(direction: 1 | -1) {
    const items = composerCompletions();
    if (items.length === 0) return;
    setCompletionIndex((current) => {
      const next = current + direction;
      if (next < 0) return items.length - 1;
      if (next >= items.length) return 0;
      return next;
    });
  }

  // Accepts the highlighted item; /skills and /problems keep completions open for sub-items.
  function acceptHighlightedCompletion() {
    const items = composerCompletions();
    const item = items[Math.min(completionIndex(), items.length - 1)];
    void applyActiveCompletion();
    setSuppressCompletion(
      item?.type !== 'slash' ||
        (item.name !== SKILLS_COMMAND_NAME && item.name !== PROBLEMS_COMMAND_NAME)
    );
  }

  async function applyActiveCompletion() {
    const completion = activeCompletion();
    const items = composerCompletions();
    const item = items[Math.min(completionIndex(), items.length - 1)];
    const completionSelection = getCompletionSelection(completion, item);
    if (!completionSelection) return;
    if (completionSelection.type === 'attach-problems') {
      attachPickedProblems(completionSelection.diagnostic);
      return;
    }

    if (completionSelection.type === 'run-slash') {
      await runSlashCommand(completionSelection.value);
      return;
    }

    if (completionSelection.type === 'set-slash') {
      if (completion?.type !== 'slash') return;
      applySlashCompletionValue(completion, completionSelection.value);
      return;
    }

    if (completionSelection.file) addContextFile(completionSelection.file);
    if (completionSelection.table) requestTableAttachment(completionSelection.table);
    if (completionSelection.session) rememberSessionReference(completionSelection.session);
    if (
      completion?.type !== 'mention' &&
      completion?.type !== 'session' &&
      completion?.type !== 'skill' &&
      completion?.type !== 'slash'
    )
      return;
    applyCompletionValue(completion, completionSelection.value);
  }

  function applySlashCompletionValue(
    completion: Extract<ReturnType<typeof getActiveCompletion>, { type: 'slash' }>,
    value: string
  ) {
    const result = applySlashCompletion(inputText(), completion, value);
    (() => {
      setInputText(result.value);
      setCaretPosition(result.cursor);
      setCompletionIndex(0);
    })();
    queueMicrotask(() => options.richEditorRef?.focus());
  }

  function requestTableAttachment(table: DatabaseTableReference) {
    const requestId = createAttachmentID();
    pendingTableAttachments.set(requestId, {
      sessionId: composerSessionId(),
      scope: getFileSearchScopeKey(),
      generation: getNewChatDraftGeneration(),
      timer: setTimeout(() => {
        if (!pendingTableAttachments.delete(requestId)) return;
        setPendingTableCount(pendingTableAttachments.size);
        showComposerNotice('Attaching the table took too long. Try selecting it again.');
      }, 30_000),
    });
    setPendingTableCount(pendingTableAttachments.size);
    postMessage({ type: 'database/attach', payload: { requestId, id: table.id } });
  }

  async function requestWorkspaceProblems(): Promise<boolean> {
    // A scope change clears the request in the same tick, before pendingProblems() publishes.
    if (!state.autoAttachProblems || options.problemsRequest) return false;
    const scope = getFileSearchScopeKey();
    const sessionId = composerSessionId();
    const generation = getNewChatDraftGeneration();
    const controller = new AbortController();
    options.problemsRequest = controller;
    setPendingProblems(true);
    const isCurrent = () =>
      !controller.signal.aborted &&
      scope === getFileSearchScopeKey() &&
      sessionId === composerSessionId() &&
      generation === getNewChatDraftGeneration() &&
      state.autoAttachProblems;
    try {
      const snapshot = await client.varro.workspaceProblems({ signal: controller.signal });
      if (!isCurrent()) return false;
      setWorkspaceProblems(snapshot);
      return true;
    } catch (error) {
      if (isCurrent())
        setProblemsError(
          error instanceof Error ? error.message : 'Could not load workspace problems'
        );
      return false;
    } finally {
      if (options.problemsRequest === controller) {
        options.problemsRequest = undefined;
        setPendingProblems(false);
      }
    }
  }

  function attachPickedProblems(diagnostic: EditorDiagnostic | null) {
    const snapshot = workspaceProblems();
    const completion = activeCompletion();
    if (!state.autoAttachProblems || !snapshot || completion?.type !== 'slash') return;
    if (snapshot.diagnostics.length === 0) return;
    const references = [...state.inlineProblems];
    const text = inputText();
    const added = uniqueProblems(
      diagnostic ? [diagnostic] : snapshot.diagnostics,
      attachedProblemKeys(text, references, state.attachedDiagnostics?.diagnostics ?? [])
    );
    let insertion = '';
    if (added.length > 0) {
      const reference = cloneInlineProblems([
        {
          id: createAttachmentID(),
          diagnostic: added[0]!,
          group: diagnostic ? undefined : added,
        },
      ])[0]!;
      references.push(reference);
      const marker = problemReferenceMarker(reference);
      insertion = `${marker}${getMentionInsertionTrailingSpace(marker, text[completion.end])}`;
    }
    (() => {
      setState(storePath('inlineProblems', references));
      setInputText(text.slice(0, completion.start) + insertion + text.slice(completion.end));
      setCaretPosition(completion.start + insertion.length);
      setCompletionIndex(0);
    })();
    if (added.length === 0) showProblemsAlreadyAdded();
    queueMicrotask(() => options.richEditorRef?.focus());
  }

  function showProblemsAlreadyAdded() {
    showSessionActionFeedback('Problems already added');
  }

  function attachProblemsFromEditor(added: EditorDiagnostic[]) {
    if (!state.autoAttachProblems || added.length === 0) return;
    const existing = uniqueProblems(state.attachedDiagnostics?.diagnostics ?? []);
    const additions = uniqueProblems(
      added,
      attachedProblemKeys(inputText(), state.inlineProblems, existing)
    );
    if (additions.length === 0) {
      showProblemsAlreadyAdded();
      queueMicrotask(() => options.richEditorRef?.focus());
      return;
    }
    const diagnostics = [...existing, ...additions];
    setState(
      storePath('attachedDiagnostics', { diagnostics, total: diagnostics.length, inline: false })
    );
    queueMicrotask(() => options.richEditorRef?.focus());
  }

  function applyCompletionValue(
    completion: Extract<
      ReturnType<typeof getActiveCompletion>,
      { type: 'mention' | 'session' | 'skill' | 'slash' }
    >,
    value: string
  ) {
    const text = inputText();
    const trailingSpace = getMentionInsertionTrailingSpace(value, text[completion.end]);
    const nextValue = `${text.slice(0, completion.start)}${value}${trailingSpace}${text.slice(completion.end)}`;
    const nextCursor = completion.start + value.length + trailingSpace.length;
    (() => {
      setInputText(nextValue);
      setCaretPosition(nextCursor);
      setCompletionIndex(0);
      setFileSearchResults([]);
      setTableSearchResults([]);
      setSessionSearchResults([]);
    })();
    latestFileSearchQuery = '';

    queueMicrotask(() => {
      if (options.richEditorRef) {
        options.richEditorRef.focus();
      }
    });
  }
  function cancelFileSearch() {
    if (fileSearchTimer) clearTimeout(fileSearchTimer);
  }
  function receiveFileSearchResults(
    payload: Extract<ExtensionMessage, { type: 'files/search-results' }>['payload']
  ) {
    if (payload.requestId !== latestFileSearchRequestId) return;
    if (payload.query !== latestFileSearchQuery) return;
    setFileSearchResults(payload.files);
    setTableSearchResults(payload.tables ?? []);
  }
  return {
    recognizedSlashCommandNames,
    commandArgumentHint,
    activeCompletion,
    problemsPickerScope,
    composerCompletions,
    completionHeader,
    completionEmptyMessage,
    showCompletionMenu,
    showMentionCompletionMenu,
    moveCompletionSelection,
    acceptHighlightedCompletion,
    applySlashCompletionValue,
    requestTableAttachment,
    attachPickedProblems,
    attachProblemsFromEditor,
    applyCompletionValue,
    cancelFileSearch,
    receiveFileSearchResults,
  };
}
