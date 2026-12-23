import type { Accessor, Setter } from 'solid-js';
import { createEffect, createMemo, createSignal, untrack } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { databaseContextDetail, databaseAttachmentDetail } from '../../../shared/database-context';
import type { DroppedFile } from '../../../shared/protocol';
import {
  formatAttachedDiagnostics,
  formatEditorProblems,
  getEditorIssueCount,
  getProblemsSeverity,
  PROBLEMS_REFERENCE,
  problemReferenceMarker,
  problemReferenceLocation,
  problemReferenceLabel,
  problemReferenceDetails,
  problemReferenceSeverity,
  hasInlineProblemsForFile,
} from '../../lib/editor-problems';
import {
  state,
  inputText,
  inputTextMutationVersion,
  setState,
  setInputText,
  addContextFile,
  removeContextFile,
  replaceClipboardImages,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import { client } from '../../lib/client';
import type { ClipboardImage } from '../../lib/app-state-types';
import { type MessageEditRequest } from '../../lib/message-edit-state';
import {
  getClipboardImageAttachmentSequence,
  getContextFileAttachmentSequence,
  getNativePdfAttachmentSequence,
} from '../../lib/attachment-order';
import { getLeafPathName, isSamePath } from '../../lib/path-display';
import { splitExternalLinkText } from '../../lib/external-link';
import type { Session } from '../../types';
import {
  formatContextLineRanges,
  getSelectionRangesFromEditorContext,
  hasExplicitContextForPath,
  subtractContextLineRanges,
  TERMINAL_SELECTION_MARKER,
} from '../../../shared/context-files';
import { normalizeSessionTitle } from '../../../shared/session-title';
import { SESSION_ID_RE } from '../../lib/session-reference';
import { lookupSessionReference } from '../../lib/session-reference-lookups';
import { createImagePreviewEffect, type PreviewImage } from '../ImagePreview';
import {
  analyzeImageCompression,
  formatImageBytes,
  hasMeaningfulImageSavings,
} from '../../lib/image-compression';
import type { CompressedImage, ImageCompressionAnalysis } from '../../lib/image-compression';
import { loadImage } from '../../lib/image-loading';
import { dismissComposerOverlays } from './composer-overlay-dismiss';
import { type RichComposerChip } from './RichComposerArea';
import { getLeadingSlashCommand, getSessionReferenceIds } from './completion';
import { SIDE_QUESTION_IMAGE_HINT } from '../chat/side-question';
import { getSideQuestionText } from '../../../shared/side-question';
import { formatSkillReference, getSkillReferences } from '../../lib/skill-reference';
import { logError } from '../../lib/log';
import {
  getFollowupAttachmentLabel,
  readFollowupAttachment,
} from '../../../shared/followup-attachment';
import { getChatAnnotationLabel, readChatAnnotation } from '../../../shared/chat-annotation';
import {
  composerFiles,
  composerClipboardImages,
  composerNativePdfs,
  composerSelection,
  composerTerminalSelection,
  composerActiveFile,
  queuedMessageEdit,
  activeContextEnabled,
} from './composer-context';

function equalStringSets(previous: Set<string>, next: Set<string>) {
  if (previous.size !== next.size) return false;
  for (const value of previous) {
    if (!next.has(value)) return false;
  }
  return true;
}
interface AttachmentsOptions {
  readonly richEditorRef: HTMLDivElement | undefined;
  readonly composerDisposed: boolean;
  workspaceSendPending: Accessor<boolean>;
  composerSessionId: () => string | null;
  composerEditingMessage: () => MessageEditRequest | null;
  setCaretPosition: Setter<number>;
  pendingImageStores: Map<string, string>;
  pendingImageLoads: Map<string, { url: string }>;
  pendingImageAnalyses: Map<string, { id: string; url: string; controller: AbortController }>;
  cancelImageAnalyses: () => void;
  compressionOwner: Accessor<string>;
  pastedFileChipText: Map<string, { ranges: string | null; text: string }>;
}
export function createComposerAttachments(options: AttachmentsOptions) {
  const {
    workspaceSendPending,
    composerSessionId,
    composerEditingMessage,
    setCaretPosition,
    pendingImageStores,
    pendingImageLoads,
    pendingImageAnalyses,
    cancelImageAnalyses,
    compressionOwner,
    pastedFileChipText,
  } = options;

  const [imageLoadResults, setImageLoadResults] = createSignal(
    new Map<string, { url: string; error: string | null }>()
  );
  const [imageAnalyses, setImageAnalyses] = createSignal(
    new Map<string, { url: string; analysis: ImageCompressionAnalysis | null }>()
  );
  const [originalImages, setOriginalImages] = createSignal(new Map<string, ClipboardImage>());
  const [compressionMenu, setCompressionMenu] = createSignal<{
    id: string;
    x: number;
    y: number;
  } | null>(null);
  const [compressionBusy, setCompressionBusy] = createSignal(false);
  const [compressionError, setCompressionError] = createSignal<string | null>(null);
  let compressionEpoch = 0;
  let imageAnalysisQueue = Promise.resolve();
  const [sessionReferences, setSessionReferences] = createSignal<
    Record<string, Pick<Session, 'id' | 'title' | 'directory'>>
  >({});
  const pendingSessionReferenceIds = new Set<string>();

  const explicitContextForActiveFile = () =>
    hasExplicitContextForPath(composerFiles(), composerActiveFile()?.path);

  const hasMentions = () =>
    visibleFiles().length > 0 ||
    visibleClipboardImages().length > 0 ||
    visibleNativePdfs().length > 0;

  function rememberSessionReference(session: Pick<Session, 'id' | 'title' | 'directory'>) {
    setSessionReferences((current) =>
      current[session.id] === session ? current : { ...current, [session.id]: session }
    );
  }

  createEffect(
    () => {
      const ids = getSessionReferenceIds(inputText());
      const references = sessionReferences();
      return ids
        .filter((id) => !references[id])
        .map((id) => ({
          id,
          loaded: state.sessions.find((session) => session.id === id),
        }));
    },
    (missing) => {
      for (const { id, loaded } of missing) {
        if (loaded) {
          rememberSessionReference(loaded);
          continue;
        }
        if (pendingSessionReferenceIds.has(id)) continue;
        pendingSessionReferenceIds.add(id);
        // A one-time lookup with the current workspace scope; the compute above decides when.
        void untrack(() => lookupSessionReference(id))
          .then((session) => {
            if (!session) return;
            if (!getSessionReferenceIds(inputText()).includes(id)) return;
            rememberSessionReference(session);
          })
          .catch(() => {})
          .finally(() => pendingSessionReferenceIds.delete(id));
      }
    }
  );

  const explicitProblemAttachment = createMemo(() => {
    const attached = state.attachedDiagnostics;
    return attached
      ? {
          count: attached.total,
          inline: attached.inline,
          text: formatAttachedDiagnostics(
            attached.diagnostics,
            attached.total,
            state.editorContext.workspacePath
          ),
        }
      : (composerEditingMessage()?.context.issues ?? null);
  });

  const inlineChips = createMemo((): RichComposerChip[] => {
    const chips: RichComposerChip[] = [];
    const text = inputText();
    const sideQuestion = getSideQuestionText(text) !== null;
    const problems = explicitProblemAttachment();
    const terminal = composerTerminalSelection();
    if (terminal && text.includes(TERMINAL_SELECTION_MARKER)) {
      const lines = terminal.text.trimEnd().split(/\r?\n/).length;
      chips.push({
        id: 'terminal-selection',
        type: 'mention-terminal',
        label: terminal.terminalName,
        detail: `${lines} ${lines === 1 ? 'line' : 'lines'}`,
        title: terminal.text,
        icon: 'terminal',
        textMarker: TERMINAL_SELECTION_MARKER,
      });
    }
    for (const reference of state.inlineProblems) {
      const marker = problemReferenceMarker(reference);
      if (!text.includes(marker)) continue;
      chips.push({
        id: `problem:${reference.id}`,
        type: 'mention-problems',
        label: problemReferenceLabel(reference),
        detail: problemReferenceLocation(reference),
        icon: 'problems',
        severity: problemReferenceSeverity(reference),
        problemDetails: problemReferenceDetails(reference, state.editorContext.workspacePath),
        disabled: !state.autoAttachProblems,
        textMarker: marker,
      });
    }
    if (problems && text.includes(PROBLEMS_REFERENCE)) {
      chips.push({
        id: 'problems',
        type: 'mention-problems',
        label: 'Problems',
        detail: String(problems.count),
        icon: 'problems',
        severity: getProblemsSeverity(problems.text),
        problemDetails: problems.text,
        disabled: !state.autoAttachProblems,
        textMarker: PROBLEMS_REFERENCE,
      });
    }

    for (const name of getSkillReferences(text)) {
      chips.push({
        id: `skill:${name}`,
        type: 'mention-skill',
        label: name,
        title: `Skill: ${name}`,
        icon: 'skill',
        textMarker: formatSkillReference(name),
      });
    }
    const leadingCommand = getLeadingSlashCommand(text);
    const leadingSkill = leadingCommand
      ? state.commands.find(
          (command) =>
            command.source === 'skill' && command.name.toLowerCase() === leadingCommand.name
        )
      : undefined;
    if (leadingSkill) {
      chips.push({
        id: `skill-command:${leadingSkill.name}`,
        type: 'mention-skill',
        label: leadingSkill.name,
        title: `Skill: ${leadingSkill.name}`,
        icon: 'skill',
        textMarker: text.trimStart().split(/\s/, 1)[0]!,
      });
    }

    for (const file of composerFiles()) {
      const annotation = readChatAnnotation(file);
      const followup = readFollowupAttachment(file);
      const label = annotation
        ? getChatAnnotationLabel(annotation.note)
        : followup
          ? getFollowupAttachmentLabel(followup.title)
          : (file.database?.name ?? getLeafPathName(file.relativePath || file.path));
      const marker = `@${file.relativePath || file.path}`;
      const directoryMarker = marker.endsWith('/') ? marker : `${marker}/`;
      const hasDirectorySlash = file.type === 'directory' && text.includes(directoryMarker);
      if (text.includes(marker)) {
        const lineRange = file.database
          ? databaseAttachmentDetail(file.database)
          : formatContextLineRanges(file.lineRanges);
        const title = file.database
          ? `${file.database.name} · ${file.database.dataSource ?? ''}`
          : lineRange
            ? `${file.relativePath || file.path} ${lineRange}`
            : file.relativePath || file.path;
        chips.push({
          id: `file:${file.path}`,
          type: 'mention-file',
          label: hasDirectorySlash ? `${label}/` : label,
          path: file.relativePath || file.path,
          title: annotation ? undefined : (followup?.prompt ?? title),
          annotation: annotation ?? undefined,
          detail: lineRange || undefined,
          icon: annotation
            ? 'message-text'
            : followup
              ? 'followup'
              : file.database
                ? 'table'
                : file.type === 'directory'
                  ? 'folder'
                  : 'file',
          textMarker: hasDirectorySlash ? directoryMarker : marker,
        });
      }
    }

    for (const image of composerClipboardImages()) {
      const marker = `[${image.filename}]`;
      if (text.includes(marker)) {
        chips.push({
          id: `img:${image.id}`,
          type: 'image',
          label: image.filename,
          path: image.filename,
          icon: 'image',
          disabled: sideQuestion,
          title: sideQuestion ? SIDE_QUESTION_IMAGE_HINT : imageError(image.id),
          previewImage: canPreviewImage(image.id)
            ? { url: image.url, alt: image.filename }
            : undefined,
          textMarker: marker,
          compressible: canCompressImage(image.id),
          compressionHint: sideQuestion ? undefined : imageCompressionHint(image.id),
        });
      }
    }

    for (const agent of state.allAgents) {
      const marker = `@${agent.name}`;
      if (text.includes(marker)) {
        chips.push({
          id: `agent:${agent.name}`,
          type: 'mention-agent',
          label: agent.name,
          icon: 'agent',
          textMarker: marker,
        });
      }
    }

    for (const session of Object.values(sessionReferences())) {
      const markers = new Set(
        Array.from(text.matchAll(SESSION_ID_RE))
          .filter((match) => (match[1] || match[2]) === session.id)
          .map((match) => match[0])
      );
      for (const marker of markers) {
        const title = normalizeSessionTitle(session.title) || 'Untitled';
        chips.push({
          id: marker.startsWith('session:') ? marker : `session-raw:${session.id}`,
          type: 'mention-session',
          label: title,
          title,
          icon: 'session',
          textMarker: marker,
        });
      }
    }

    const externalLinks = new Map(
      splitExternalLinkText(text).flatMap((segment) =>
        segment.type === 'external-link' ? [[segment.href, segment.kind] as const] : []
      )
    );
    for (const [href, kind] of externalLinks) {
      chips.push({
        id: `external-link:${href}`,
        type: 'external-link',
        label: href,
        title: href,
        icon: kind === 'git' ? 'git' : 'external-link',
        textMarker: href,
      });
    }

    return chips;
  });

  const inlineAttachmentChipIds = createMemo(
    () => {
      const ids = new Set<string>();
      for (const chip of inlineChips()) {
        if (chip.type === 'mention-file' || chip.type === 'image') ids.add(chip.id);
      }
      return ids;
    },
    { equals: equalStringSets }
  );

  const [sendingInlineAttachments, setSendingInlineAttachments] = createSignal<{
    sessionId: string | null;
    ids: Set<string>;
    terminal: typeof state.terminalSelection;
    diagnostics: typeof state.attachedDiagnostics;
  } | null>(null);
  createEffect(composerSessionId, (sessionId, previousSessionId) => {
    const sending = untrack(sendingInlineAttachments);
    if (!sending || sending.sessionId === sessionId) return;
    // The first send acquires a session ID before its attachments are cleared.
    // Keep that same submitted draft hidden through this ownership handoff.
    if (previousSessionId === null && sending.sessionId === null && sessionId) {
      setSendingInlineAttachments({ ...sending, sessionId });
    } else {
      setSendingInlineAttachments(null);
    }
  });
  const sendingAttachments = () => {
    const sending = sendingInlineAttachments();
    return sending?.sessionId === composerSessionId() ? sending : null;
  };
  const visibleTerminalSelection = () =>
    sendingAttachments()?.terminal === composerTerminalSelection()
      ? null
      : composerTerminalSelection();
  const visibleDiagnostics = () =>
    sendingAttachments()?.diagnostics === state.attachedDiagnostics
      ? null
      : state.attachedDiagnostics;
  function hideSubmittedAttachments(sessionId: string | null) {
    setSendingInlineAttachments({
      sessionId,
      ids: new Set([
        ...inlineAttachmentChipIds(),
        ...composerFiles().map((file) => `file:${file.path}`),
        ...composerClipboardImages().map((image) => `img:${image.id}`),
        ...composerNativePdfs().map((pdf) => `pdf:${pdf.id}`),
      ]),
      terminal: composerTerminalSelection(),
      diagnostics: state.attachedDiagnostics,
    });
  }
  const isInlineAttachment = (id: string) => {
    const sending = sendingInlineAttachments();
    return (
      inlineAttachmentChipIds().has(id) ||
      (sending?.sessionId === composerSessionId() && sending.ids.has(id))
    );
  };

  function canCompressImage(id: string): boolean {
    const image = state.clipboardImages.find((item) => item.id === id);
    if (!image || imageError(id)) return false;
    const original = originalImages().get(id);
    const entry = imageAnalyses().get(id);
    return (
      !!(original && original.url !== image.url) ||
      !!(entry?.url === image.url && (entry.analysis?.recommended || entry.analysis?.smaller))
    );
  }

  function imageCompressionHint(id: string): string | undefined {
    const image = state.clipboardImages.find((item) => item.id === id);
    const entry = imageAnalyses().get(id);
    if (
      !image ||
      imageError(id) ||
      entry?.url !== image.url ||
      !(entry.analysis?.recommended || entry.analysis?.smaller)
    )
      return undefined;
    return `Large image · ${formatImageBytes(image.size)} · Right-click for compression options to shrink it.`;
  }

  function openImageCompression(id: string, event: MouseEvent) {
    if (!canCompressImage(id)) return;
    dismissComposerOverlays();
    const target =
      event.target instanceof Element
        ? event.target
            .closest<HTMLElement>('.inline-chip, .chat-attachment-chip')
            ?.getBoundingClientRect()
        : null;
    setCompressionError(null);
    setCompressionMenu({
      id,
      x: target?.left ?? event.clientX,
      y: target?.top ?? event.clientY,
    });
  }

  function closeImageCompression(restoreFocus = false) {
    setCompressionMenu(null);
    if (restoreFocus) options.richEditorRef?.focus();
  }

  createEffect(compressionOwner, () => {
    compressionEpoch += 1;
    cancelImageAnalyses();
    setOriginalImages(new Map());
    setImageAnalyses(new Map());
    setCompressionMenu(null);
    setCompressionBusy(false);
  });

  function imageError(id: string): string | undefined {
    const image = composerClipboardImages().find((item) => item.id === id);
    const result = imageLoadResults().get(id);
    return image && result?.url === image.url && result.error
      ? `Preview unavailable: ${result.error}. The original image is attached.`
      : undefined;
  }

  function canPreviewImage(id: string): boolean {
    const image = composerClipboardImages().find((item) => item.id === id);
    const result = imageLoadResults().get(id);
    return !!image && result?.url === image.url && result.error === null;
  }

  // Decode readiness belongs to image content, not the chat or compression owner.
  createEffect(
    () => composerClipboardImages().map((image) => ({ id: image.id, url: image.url })),
    (images) => {
      const current = untrack(imageLoadResults);
      setImageLoadResults(
        new Map(
          [...current].filter(([id, result]) =>
            images.some((image) => image.id === id && image.url === result.url)
          )
        )
      );
      for (const [id, pending] of pendingImageLoads) {
        if (!images.some((image) => image.id === id && image.url === pending.url)) {
          pendingImageLoads.delete(id);
        }
      }
      for (const image of images) {
        if (
          current.get(image.id)?.url === image.url ||
          pendingImageLoads.get(image.id)?.url === image.url
        )
          continue;
        const pending = { url: image.url };
        pendingImageLoads.set(image.id, pending);
        const complete = (error: string | null) => {
          if (options.composerDisposed || pendingImageLoads.get(image.id) !== pending) return;
          pendingImageLoads.delete(image.id);
          setImageLoadResults((results) =>
            new Map(results).set(image.id, { url: image.url, error })
          );
        };
        void (async () => {
          try {
            await loadImage(image.url);
            complete(null);
          } catch (error) {
            complete(error instanceof Error ? error.message : 'Could not decode the image');
          }
        })();
      }
    }
  );

  createEffect(
    () => {
      void compressionOwner();
      return composerClipboardImages().map((image) => ({ ...image }));
    },
    (images) => {
      const epoch = compressionEpoch;
      const current = untrack(imageAnalyses);
      setImageAnalyses(
        new Map(
          [...current].filter(([id, entry]) =>
            images.some((image) => image.id === id && image.url === entry.url)
          )
        )
      );
      const menu = untrack(compressionMenu);
      if (menu && !images.some((image) => image.id === menu.id)) setCompressionMenu(null);
      for (const [key, pending] of pendingImageAnalyses) {
        if (images.some((image) => image.id === pending.id && image.url === pending.url)) continue;
        pending.controller.abort();
        pendingImageAnalyses.delete(key);
      }
      for (const image of images) {
        const key = `${epoch}:${image.id}`;
        if (current.get(image.id)?.url === image.url || pendingImageAnalyses.has(key)) continue;
        const controller = new AbortController();
        pendingImageAnalyses.set(key, { id: image.id, url: image.url, controller });
        imageAnalysisQueue = imageAnalysisQueue
          .then(async () => {
            if (
              controller.signal.aborted ||
              options.composerDisposed ||
              compressionEpoch !== epoch ||
              !state.clipboardImages.some((item) => item.id === image.id && item.url === image.url)
            )
              return;
            let analysis: ImageCompressionAnalysis | null = null;
            try {
              analysis = await analyzeImageCompression(image, controller.signal);
            } catch (error) {
              if (!controller.signal.aborted) logError('chat-input:analyzeImageCompression', error);
            }
            if (
              controller.signal.aborted ||
              options.composerDisposed ||
              compressionEpoch !== epoch ||
              !state.clipboardImages.some((item) => item.id === image.id && item.url === image.url)
            )
              return;
            setImageAnalyses((entries) =>
              new Map(entries).set(image.id, { url: image.url, analysis })
            );
          })
          .finally(() => {
            if (pendingImageAnalyses.get(key)?.controller === controller)
              pendingImageAnalyses.delete(key);
          });
      }
    }
  );

  function replaceCompressedImage(id: string, replacement: ClipboardImage) {
    const previous = state.clipboardImages.find((image) => image.id === id);
    if (
      !previous ||
      pendingImageStores.has(id) ||
      sendingAttachments()?.ids.has(`img:${id}`) ||
      workspaceSendPending()
    ) {
      setCompressionError('Wait for the current image operation to finish, then try again.');
      return;
    }
    if (previous.contextFile && previous.contextFile.path !== replacement.contextFile?.path) {
      postMessage({
        type: 'images/release',
        payload: {
          paths: [previous.contextFile.path],
          deferred: true,
          sessionId: composerSessionId() ?? undefined,
        },
      });
    }
    replaceClipboardImages(
      state.clipboardImages.map((image) => (image.id === id ? replacement : { ...image }))
    );
    closeImageCompression(true);
  }

  function applyImageCompression(compressed: CompressedImage) {
    const menu = compressionMenu();
    const image = state.clipboardImages.find((item) => item.id === menu?.id);
    if (!menu || !image || compressionBusy()) return;
    const snapshot = { ...image };
    const epoch = compressionEpoch;
    setCompressionBusy(true);
    setCompressionError(null);
    try {
      if (
        options.composerDisposed ||
        epoch !== compressionEpoch ||
        compressionMenu() !== menu ||
        !state.clipboardImages.some((item) => item.id === snapshot.id && item.url === snapshot.url)
      )
        return;
      if (!hasMeaningfulImageSavings(snapshot.size, compressed.size))
        throw new Error('This option no longer meaningfully reduces the image size.');
      if (
        pendingImageStores.has(snapshot.id) ||
        sendingAttachments()?.ids.has(`img:${snapshot.id}`) ||
        workspaceSendPending()
      )
        throw new Error('Wait for the current image operation to finish, then try again.');
      setOriginalImages((entries) =>
        new Map(entries).set(snapshot.id, entries.get(snapshot.id) ?? snapshot)
      );
      replaceCompressedImage(snapshot.id, {
        ...snapshot,
        url: compressed.url,
        mime: compressed.mime,
        size: compressed.size,
        contentKey: snapshot.contentKey ?? snapshot.url,
        contextFile: undefined,
      });
    } catch (error) {
      if (epoch === compressionEpoch && compressionMenu() === menu)
        setCompressionError(
          error instanceof Error ? error.message : 'Could not compress the image'
        );
    } finally {
      if (epoch === compressionEpoch) setCompressionBusy(false);
    }
  }

  const visibleFiles = createMemo(() =>
    composerFiles()
      .filter((f) => !isInlineAttachment(`file:${f.path}`))
      .map((file) => ({
        ...file,
        attachmentSequence: file.attachmentSequence ?? getContextFileAttachmentSequence(file.path),
      }))
  );
  const visibleClipboardImages = createMemo(() =>
    composerClipboardImages()
      .filter((img) => !isInlineAttachment(`img:${img.id}`))
      .map((image) => ({
        ...image,
        attachmentSequence:
          image.attachmentSequence ?? getClipboardImageAttachmentSequence(image.id),
      }))
  );
  const visibleNativePdfs = createMemo(() =>
    composerNativePdfs()
      .filter((pdf) => !isInlineAttachment(`pdf:${pdf.id}`))
      .map((pdf) => ({
        ...pdf,
        attachmentSequence: pdf.attachmentSequence ?? getNativePdfAttachmentSequence(pdf.id),
      }))
  );

  const [previewImageId, setPreviewImageId] = createSignal<string | null>(null);
  const previewableImages = createMemo(() =>
    composerClipboardImages().filter((image) => canPreviewImage(image.id))
  );
  const previewImageIndex = createMemo(() => {
    const id = previewImageId();
    if (!id) return -1;
    return previewableImages().findIndex((image) => image.id === id);
  });
  const previewImage = (): PreviewImage | null => {
    const image = previewableImages()[previewImageIndex()];
    if (!image) return null;
    return { url: image.url, alt: image.filename, title: image.filename, mime: image.mime };
  };
  const stepImagePreview = (delta: number) => {
    const images = previewableImages();
    const index = previewImageIndex();
    if (images.length <= 1 || index < 0) return;
    setPreviewImageId(images[(index + delta + images.length) % images.length]!.id);
  };
  createImagePreviewEffect(
    () => previewImage() !== null,
    () => setPreviewImageId(null),
    {
      canNavigate: () => composerClipboardImages().length > 1,
      onPrevious: () => stepImagePreview(-1),
      onNext: () => stepImagePreview(1),
    }
  );

  const activeContext = createMemo(() => {
    if (
      !composerEditingMessage() &&
      composerExtensionContexts()?.some((context) => context.placement === 'replace-document')
    )
      return null;
    const database = state.editorContext.databaseContext;
    if (database && !composerEditingMessage())
      return {
        filename: database.name,
        icon: 'table' as const,
        lineRange: databaseContextDetail(database),
      };
    if (!state.autoAttachActiveFile) return null;
    const file = composerActiveFile();
    const editorText = state.editorContext.editorText;
    if (!file && !editorText) return null;
    const selectedLines = editorText
      ? [editorText.range]
      : getSelectionRangesFromEditorContext(composerSelection());
    const explicitFile = file && !editorText ? explicitContextForActiveFile() : null;
    if (
      explicitFile &&
      selectedLines.length > 0 &&
      subtractContextLineRanges(selectedLines, explicitFile.lineRanges).length === 0
    ) {
      return null;
    }
    if (
      file &&
      !editorText &&
      explicitFile &&
      (composerEditingMessage() || selectedLines.length === 0)
    )
      return null;
    const displayPath = getLeafPathName(
      editorText?.relativePath || file?.relativePath || file?.path || ''
    );
    const lineRange = formatContextLineRanges(selectedLines);
    return {
      filename: displayPath,
      lineRange,
    };
  });
  const activeContextTitle = createMemo(() => {
    const context = activeContext();
    if (!context) return null;
    const label = context.lineRange ? `${context.filename} ${context.lineRange}` : context.filename;
    const source = state.editorContext.databaseContext ? 'database' : 'document';
    return `${label}${
      activeContextEnabled(composerSessionId())
        ? ` · Click to disable current ${source} context`
        : ` · Current ${source} context is disabled. Click to enable it again`
    }`;
  });
  const canPinActiveContext = () => {
    const context = activeContext();
    if (!context || context.icon === 'table') return false;
    if (!composerActiveFile()?.path) return false;
    const explicitFile = explicitContextForActiveFile();
    if (!explicitFile) return true;
    return (
      !!explicitFile.lineRanges?.length &&
      subtractContextLineRanges(
        getSelectionRangesFromEditorContext(composerSelection()),
        explicitFile.lineRanges
      ).length > 0
    );
  };
  const pinActiveContext = () => {
    const file = composerActiveFile();
    if (!file?.path) return;
    const lineRanges = getSelectionRangesFromEditorContext(composerSelection());
    addContextFile({
      path: file.path,
      relativePath: file.relativePath,
      type: 'file',
      lineRanges: lineRanges.length > 0 ? lineRanges : undefined,
    });
  };
  const hasAttachmentStripItems = () =>
    !!composerExtensionContexts()?.length ||
    !!activeContext() ||
    composerIssueCount() > 0 ||
    (!!visibleTerminalSelection() && !inputText().includes(TERMINAL_SELECTION_MARKER)) ||
    (state.autoAttachProblems && !!visibleDiagnostics() && !visibleDiagnostics()!.inline) ||
    hasMentions();

  const composerIssueCount = createMemo(() => {
    if (!state.autoAttachProblems) return 0;
    if (state.attachedDiagnostics) return 0;
    const editing = composerEditingMessage();
    return editing
      ? editing.context.issues?.inline
        ? 0
        : (editing.context.issues?.count ?? 0)
      : hasInlineProblemsForFile(
            inputText(),
            state.inlineProblems,
            state.editorContext.activeFile?.path
          )
        ? 0
        : getEditorIssueCount(state.editorContext);
  });

  function composerExtensionContexts() {
    const editing = composerEditingMessage();
    if (editing) return editing.context.extensionContexts ?? [];
    const queued = state.queuedMessages.find((item) => item.id === queuedMessageEdit()?.id);
    return queued?.queuedContext
      ? queued.queuedContext.editorContext.extensionContexts
      : state.editorContext.extensionContexts;
  }

  const composerProblemDetails = createMemo(() => {
    if (!state.autoAttachProblems) return null;
    const attached = state.attachedDiagnostics;
    if (attached)
      return formatAttachedDiagnostics(
        attached.diagnostics,
        attached.total,
        state.editorContext.workspacePath
      );
    const editing = composerEditingMessage();
    return editing
      ? (editing.context.issues?.text ?? null)
      : formatEditorProblems(state.editorContext);
  });

  function expandableFile(chipId: string) {
    if (!chipId.startsWith('file:')) return null;
    const path = chipId.slice(5);
    const file = composerFiles().find((item) => isSamePath(item.path, path));
    return file?.type === 'file' && (file.pastedText !== undefined || file.lineRanges?.length)
      ? file
      : null;
  }

  function isChipExpandable(chipId: string) {
    return chipId === 'terminal-selection'
      ? !!composerTerminalSelection()
      : !!expandableFile(chipId);
  }

  async function readContextLines(file: DroppedFile) {
    const content = await client.varro.readWorkspaceFile(file.path);
    if (content === null) return null;
    const lines = content.split(/\r?\n/);
    return (file.lineRanges ?? [])
      .map((range) => lines.slice(range.startLine - 1, range.endLine).join('\n'))
      .join('\n');
  }

  async function expandChip(chipId: string) {
    const chip = inlineChips().find((item) => item.id === chipId);
    if (!chip) return;
    const owner = {
      sessionId: composerSessionId(),
      mutationVersion: inputTextMutationVersion(),
      value: inputText(),
    };
    let text: string | null;
    let detach: () => void;
    const terminal = composerTerminalSelection();
    if (chipId === 'terminal-selection' && terminal) {
      text = terminal.text;
      detach = () => {
        setState(storePath('terminalSelection', null));
        postMessage({ type: 'terminal-selection/clear' });
      };
    } else {
      const file = expandableFile(chipId);
      if (!file) return;
      const pasted = pastedFileChipText.get(file.path);
      try {
        text =
          readFollowupAttachment(file)?.prompt ??
          file.pastedText ??
          (pasted?.ranges === formatContextLineRanges(file.lineRanges)
            ? pasted.text
            : await readContextLines(file));
      } catch (err) {
        logError('chat-input:expandChip', err);
        return;
      }
      detach = () => {
        removeContextFile(file.path);
      };
    }
    if (
      text === null ||
      options.composerDisposed ||
      composerSessionId() !== owner.sessionId ||
      inputTextMutationVersion() !== owner.mutationVersion ||
      inputText() !== owner.value
    ) {
      return;
    }
    const [first = '', ...rest] = owner.value.split(chip.textMarker);
    const expanded = text;
    (() => {
      detach();
      setInputText([first, ...rest].join(expanded));
      setCaretPosition(first.length + expanded.length);
    })();
  }
  return {
    imageLoadResults,
    imageAnalyses,
    originalImages,
    compressionMenu,
    compressionBusy,
    compressionError,
    rememberSessionReference,
    explicitProblemAttachment,
    inlineChips,
    setSendingInlineAttachments,
    visibleTerminalSelection,
    visibleDiagnostics,
    hideSubmittedAttachments,
    canCompressImage,
    imageCompressionHint,
    openImageCompression,
    closeImageCompression,
    imageError,
    canPreviewImage,
    replaceCompressedImage,
    applyImageCompression,
    visibleFiles,
    visibleClipboardImages,
    visibleNativePdfs,
    setPreviewImageId,
    previewableImages,
    previewImageIndex,
    previewImage,
    stepImagePreview,
    activeContext,
    activeContextTitle,
    canPinActiveContext,
    pinActiveContext,
    hasAttachmentStripItems,
    composerIssueCount,
    composerExtensionContexts,
    composerProblemDetails,
    isChipExpandable,
    expandChip,
  };
}
