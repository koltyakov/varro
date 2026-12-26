import { $PROXY, createMemo, createRoot, runWithOwner, type Accessor, getObserver } from 'solid-js';
import { readExtensionContextBlock } from '../../shared/extension-context';
import type { ExtensionContext } from '../../shared/extension-context';
import { readLegacyExtensionContext } from '../host/extensions';
import { SESSION_RESUME_PROMPT } from '../../shared/session-pauses';
import type {
  DatabaseContext,
  DatabaseAttachment,
  InlineProblemAttachment,
} from '../../shared/protocol';
import { isDatabaseContext, parseDatabaseAttachmentReference } from '../../shared/database-context';
import { isAbsolutePath, normalizePath } from './path-display';

import type {
  AgentPart,
  AssistantMessage,
  FilePart,
  MessageEntry,
  Part,
  TextPart,
  ToolPart,
} from '../types';
import { parseSelectionReference } from '../../shared/context-files';
import { parseSkillAttachment } from './skill-reference';
import { parseIssueAttachment, parseInlineProblem } from './editor-problems';
import type { IssueAttachment } from './editor-problems';
import { splitExternalLinkText } from './external-link';

export type MessageAttachment =
  | { type: 'extension-context'; context: ExtensionContext }
  | { type: 'problem-reference'; reference: InlineProblemAttachment }
  | ({ type: 'issues' } & IssueAttachment)
  | { type: 'database'; context: DatabaseContext }
  | { type: 'skill'; name: string }
  | {
      type: 'file-selection';
      filename: string;
      lineRanges: Array<{ startLine: number; endLine: number }>;
    }
  | {
      type: 'editor-text';
      filename: string;
      kind: 'selection' | 'dirty-buffer';
      language: string;
      lineRange: { startLine: number; endLine: number };
      text?: string;
      truncated: boolean;
    }
  | { type: 'terminal-selection'; terminalName: string; text?: string }
  | { type: 'file-reference'; path: string; isDirectory: boolean; database?: DatabaseAttachment };

export type ParsedUserMessageContent = {
  messageTexts: string[];
  automaticActions: string[];
  automaticParts: ToolPart[];
  attachments: MessageAttachment[];
  fileParts: FilePart[];
  agentParts: AgentPart[];
};

const VISION_DELEGATION_CONTEXT_RE =
  /^\[Image for @[^:\]\n]+: [^\]\n]+\]\n(?:When calling the [^\n]+ subagent, include|Call the [^\n]+ subagent to inspect this image before responding\. Include) \{file:[^}\n]+\} in its task prompt\.$/;

const parsedUserMessageContentCache = new WeakMap<object, Accessor<ParsedUserMessageContent>>();

// `null` marks parts whose first reader has not parsed them yet.
const snapshotParses = new WeakMap<Part[], ParsedUserMessageContent | null>();

/**
 * Lets every pass over an immutable record snapshot share one parse. A changed prompt gets a new
 * snapshot with a new parts array, so an entry never goes stale.
 */
export function shareSnapshotParse(parts: Part[]) {
  if (!snapshotParses.has(parts)) snapshotParses.set(parts, null);
}

/**
 * Many whole-history passes parse the same prompts after every transcript update. Store-backed
 * parts share one tracked parse that reruns only when a field it reads changes. Plain arrays and
 * store-update drafts, which are not tracked, are parsed directly. Treat the result as read-only.
 */
export function parseUserMessageContent(parts: Part[]): ParsedUserMessageContent {
  const shared = snapshotParses.get(parts);
  if (shared) return shared;
  if (shared === null) {
    const parsedSnapshot = parseUserMessageParts(parts);
    snapshotParses.set(parts, parsedSnapshot);
    return parsedSnapshot;
  }
  // Imperative draft reads need the transaction's current fields, not a
  // previously committed memo. Only tracking readers share the cached parse.
  // SAFETY: $PROXY is the public store-proxy identity marker; plain arrays have no marker.
  if (!getObserver() || (parts as Part[] & { [$PROXY]?: unknown })[$PROXY] !== parts) {
    return parseUserMessageParts(parts);
  }
  let parsed = parsedUserMessageContentCache.get(parts);
  if (!parsed) {
    // The shared cache outlives whichever virtual row first asks for it.
    // Solid 2 roots otherwise inherit that row's disposal lifetime.
    parsed = runWithOwner(null, () =>
      createRoot(() => createMemo(() => parseUserMessageParts(parts)))
    );
    if (!parsed) throw new Error('Unable to create the shared prompt parser');
    parsedUserMessageContentCache.set(parts, parsed);
  }
  return parsed();
}

function parseUserMessageParts(parts: Part[]): ParsedUserMessageContent {
  const messageTexts: string[] = [];
  const automaticActions = new Set<string>();
  const automaticParts: ToolPart[] = [];
  const attachments: MessageAttachment[] = [];
  const fileParts: FilePart[] = [];
  const agentParts: AgentPart[] = [];

  for (const part of parts) {
    if (part.type === 'file') {
      if (!fileParts.some((file) => file.url === part.url && file.mime === part.mime)) {
        fileParts.push(part);
      }
      continue;
    }

    if (part.type === 'agent') {
      agentParts.push(part);
      continue;
    }

    if (part.type !== 'text') continue;
    // SAFETY: The surrounding shape or discriminator check establishes the TextPart contract used below.
    const text = (part as TextPart).text;
    if (!text || text === SESSION_RESUME_PROMPT || isVisionDelegationContextText(text)) continue;
    const problemReference = parseInlineProblem(text);
    if (problemReference) {
      attachments.push({ type: 'problem-reference', reference: problemReference });
      continue;
    }
    const skill = parseSkillAttachment(text);
    if (skill) {
      if (
        !attachments.some((attachment) => attachment.type === 'skill' && attachment.name === skill)
      ) {
        attachments.push({ type: 'skill', name: skill });
      }
      continue;
    }

    if (part.synthetic && part.subagentResult) {
      const result = part.subagentResult;
      const outcome = result.backgroundPending
        ? 'progress'
        : result.state === 'completed'
          ? 'completed'
          : result.state === 'error'
            ? 'failed'
            : 'cancelled';
      const title = `Subagent ${outcome}${result.description ? `: ${result.description}` : ''}`;
      automaticActions.add(title);
      automaticParts.push(automaticActionPart(part, title));
      continue;
    }

    // Command output can contain thousands of lines, including examples of
    // attachment markers. Those lines belong to the tool, not the prompt.
    if (!part.synthetic || !SHELL_HEADER_RE.test(text.trimStart())) {
      const parsedText = parseUserMessageText(text);
      attachments.push(...parsedText.attachments);
      if (!part.synthetic) {
        messageTexts.push(...parsedText.messageTexts);
        continue;
      }
      if (!parsedText.messageTexts.some((value) => value.trim())) continue;
    }

    const action = getAutomaticAction(part);
    if (action) {
      automaticActions.add(action);
      automaticParts.push(automaticActionPart(part, action));
    }
  }

  // A file/resource read emits both a descriptive part and an arbitrary content part.
  if (
    automaticActions.has('Added file context') ||
    automaticActions.has('Added MCP resource context')
  ) {
    automaticActions.delete('Added automatic context');
  }
  return {
    messageTexts,
    automaticActions: [...automaticActions],
    automaticParts,
    attachments: attachments.filter(
      (attachment, index) =>
        attachments.findIndex(
          (candidate) => JSON.stringify(candidate) === JSON.stringify(attachment)
        ) === index &&
        !(
          attachment.type === 'file-reference' &&
          fileParts.some(
            (part) => part.filename === attachment.path || part.source?.path === attachment.path
          )
        )
    ),
    fileParts,
    agentParts,
  };
}

const SHELL_HEADER_RE =
  /^<(?:shell|background-result kind="shell")\s+((?:"[^"]*"|'[^']*'|[^'">])*)>/;

function automaticActionPart(part: TextPart, title: string): ToolPart {
  const text = part.text.trim();
  const result = part.subagentResult;
  if (result) {
    // Native metadata owns attribution. The wrapper is stripped only for display.
    const output = text
      .replace(/^<(?:subagent|background-result kind="subagent")(?:\s[^\n]*)?>\r?\n/, '')
      .replace(/\r?\n<\/(?:subagent|background-result)>$/, '');
    const input = { description: title, subagent_type: result.agent };
    const metadata = { sessionID: result.sessionID };
    const time = { start: part.time?.start ?? 0, end: part.time?.end ?? part.time?.start ?? 0 };
    return {
      id: part.id,
      messageID: part.messageID,
      sessionID: part.sessionID,
      type: 'tool',
      // A result is a notification, not another subagent invocation.
      tool: 'automatic_action',
      callID: `automatic:${part.id}`,
      state:
        result.state === 'completed'
          ? { status: 'completed', input, output, title, metadata, time }
          : {
              status: 'error',
              input,
              error: result.state === 'cancelled' ? `Aborted: ${output || title}` : output || title,
              metadata,
              time,
            },
    };
  }
  const shell = SHELL_HEADER_RE.exec(text);
  const input: Record<string, string> = {};
  if (shell) {
    for (const match of shell[1]!.matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)')/g)) {
      input[match[1]!] = match[2] ?? match[3]!;
    }
  }
  const output = shell
    ? text
        .slice(shell[0].length)
        .replace(/<\/(?:shell|background-result)>\s*$/, '')
        .trim()
    : part.text;
  const time = { start: part.time?.start ?? 0, end: part.time?.end ?? part.time?.start ?? 0 };
  return {
    id: part.id,
    messageID: part.messageID,
    sessionID: part.sessionID,
    type: 'tool',
    tool: 'automatic_action',
    callID: `automatic:${part.id}`,
    state:
      input.state === 'failed' || input.state === 'error'
        ? {
            status: 'error',
            input: { ...input, description: title },
            error: output || title,
            metadata: {},
            time,
          }
        : { status: 'completed', input, output, title, metadata: {}, time },
  };
}

// Presentation only: retain server message/part identities without changing canonical history.
export function getAutomaticActionInfo(info: MessageEntry['info']): AssistantMessage {
  return {
    id: info.id,
    sessionID: info.sessionID,
    role: 'assistant',
    time: { created: info.time.created, completed: info.time.created },
    parentID: '',
    modelID: '',
    providerID: '',
    mode: 'automatic',
    path: { cwd: '', root: '' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

function getAutomaticAction(part: TextPart): string | null {
  const text = part.text.trim();
  if (
    part.metadata?.compaction_continue === true ||
    text.endsWith(
      'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.'
    )
  )
    return 'Continued after context compaction';
  if (text === 'Summarize the task tool output above and continue with your task.') {
    return 'Continued after subagent task';
  }
  if (text === 'The following tool was executed by the user') return 'Ran a shell command';
  if (
    text.startsWith('The server restarted while you were working.') ||
    text.startsWith('The previous response was interrupted.') ||
    text.startsWith(
      'Continue from where you were interrupted by the server restart or extension reload.'
    )
  ) {
    return 'Resumed after interruption';
  }
  if (text.startsWith('Instructions from:')) return 'Loaded agent instructions';
  const shell = SHELL_HEADER_RE.exec(text);
  if (shell) {
    const header = shell[1] ?? '';
    if (/\bstate=(?:"cancelled"|'cancelled')/.test(header)) return 'Background command cancelled';
    if (/\bstate=(?:"(?:failed|error)"|'(?:failed|error)')/.test(header))
      return 'Background command failed';
    return 'Background command finished';
  }
  if (/^The plan at .+ has been approved, you can now edit files\. Execute the plan$/s.test(text)) {
    return 'Started approved plan';
  }
  if (text.startsWith('<system-reminder>')) {
    if (text.includes('Your operational mode has changed from plan to build.'))
      return 'Switched to build mode';
    if (text.includes('Plan mode is active') || text.includes('Plan Mode'))
      return 'Entered plan mode';
    return null;
  }
  if (/^The user explicitly (?:mentioned these skills|invoked .+ skill)/s.test(text)) {
    return 'Added skill instructions';
  }
  if (
    text.startsWith('Use the above message and context to generate a prompt and call the task tool')
  ) {
    return 'Requested subagent task';
  }
  if (text.startsWith('Read tool failed to read ')) return 'Could not read attached file';
  if (
    text.startsWith('Called the Read tool with the following input:') ||
    text.startsWith('<path>')
  ) {
    return 'Added file context';
  }
  if (text.startsWith('Failed to read MCP resource ')) return 'Could not read MCP resource';
  if (text.startsWith('[Binary MCP resource omitted:')) return 'Skipped unsupported MCP attachment';
  if (
    text.startsWith('Reading MCP resource:') ||
    text.startsWith('[Binary MCP resource attached:')
  ) {
    return 'Added MCP resource context';
  }
  return 'Added automatic context';
}

export function hasUserMessageContent(parsed: ParsedUserMessageContent): boolean {
  return (
    parsed.messageTexts.some((text) => text.trim().length > 0) ||
    parsed.attachments.length > 0 ||
    parsed.fileParts.length > 0 ||
    parsed.agentParts.length > 0
  );
}

function isVisionDelegationContextText(text: string): boolean {
  return VISION_DELEGATION_CONTEXT_RE.test(text.replace(/\r\n?/g, '\n').trim());
}

type ParsedUserMessageText = {
  messageTexts: string[];
  attachments: MessageAttachment[];
};

function parseUserMessageText(text: string): ParsedUserMessageText {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const messageTexts: string[] = [];
  const attachments: MessageAttachment[] = [];
  const textBuffer: string[] = [];
  const standaloneReference = isStandaloneFileReference(normalized.trim());
  // Older sends could append bare absolute attachment paths before V2 joined the parts.
  // Recover only a trailing path block; inline prose and fenced examples stay text.
  let trailingPathStart = lines.length;
  while (trailingPathStart > 0) {
    const line = lines[trailingPathStart - 1]!.trim();
    if (line && !(isAbsolutePath(normalizePath(line)) && isStandaloneFileReference(line))) break;
    trailingPathStart -= 1;
  }
  let inCodeFence = false;

  const flushTextBuffer = () => {
    const content = textBuffer.join('\n').replace(/^\n+/, '').replace(/\n+$/, '');
    textBuffer.length = 0;
    if (content.length > 0) {
      messageTexts.push(content);
    }
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const trimmedLine = line.trim();

    if (!inCodeFence) {
      // V2 can join generated routing context to the user's prompt in one text part.
      const visionContextStart = line.lastIndexOf('[Image for @');
      if (
        visionContextStart !== -1 &&
        isVisionDelegationContextText(
          `${line.slice(visionContextStart)}\n${lines[index + 1] ?? ''}`
        )
      ) {
        const prefix = line.slice(0, visionContextStart).trimEnd();
        if (prefix) textBuffer.push(prefix);
        index += 1;
        continue;
      }
      const extensionBlock =
        readExtensionContextBlock(lines, index) ?? readLegacyExtensionContext(lines, index);
      if (extensionBlock) {
        flushTextBuffer();
        attachments.push({ type: 'extension-context', context: extensionBlock.context });
        index = extensionBlock.end;
        continue;
      }
      // V2 previously joined the prompt and generated skill requests into one text part.
      const skill = parseSkillAttachment(`${line}\n${lines[index + 1] ?? ''}`);
      if (skill) {
        flushTextBuffer();
        attachments.push({ type: 'skill', name: skill });
        index += 1;
        continue;
      }
      // Some backends join prompt and context parts into one text part.
      if (parseIssueAttachment(`${line}\n`)) {
        let end = index + 1;
        while (end < lines.length) {
          const candidate = lines[end]!.trim();
          if (
            parseIssueAttachment(`${candidate}\n`) ||
            parseSkillAttachment(`${lines[end]}\n${lines[end + 1] ?? ''}`) ||
            isVisionDelegationContextText(`${lines[end]}\n${lines[end + 1] ?? ''}`) ||
            parseUserMessageAttachmentLine(candidate, false) ||
            /^\[(?:Working directory:|Database context\]|Extension context\]|Selection from terminal |Unsaved (?:selection|buffer) from |Problem [\w-]+\])/.test(
              candidate
            )
          )
            break;
          end += 1;
        }
        const issues = parseIssueAttachment(lines.slice(index, end).join('\n').trimEnd());
        if (issues) {
          flushTextBuffer();
          attachments.push({ type: 'issues', ...issues });
          index = end - 1;
          continue;
        }
      }

      if (trimmedLine.startsWith('[Working directory:')) {
        flushTextBuffer();
        continue;
      }

      if (trimmedLine === '[Database context]') {
        const openingFence = lines[index + 1]?.trim().match(/^(`{3,})json$/);
        if (openingFence) {
          const end = lines.findIndex(
            (candidate, position) => position > index + 1 && candidate.trim() === openingFence[1]
          );
          if (end !== -1) {
            try {
              const context: unknown = JSON.parse(lines.slice(index + 2, end).join('\n'));
              if (isDatabaseContext(context)) {
                flushTextBuffer();
                attachments.push({ type: 'database', context });
                index = end;
                continue;
              }
            } catch {
              // Malformed context remains visible as ordinary message text.
            }
          }
        }
      }

      const terminalMatch = trimmedLine.match(/^\[Selection from terminal (.+?)\]/);
      if (terminalMatch) {
        flushTextBuffer();
        let terminalText = '';

        const openingFence = lines[index + 1]?.trim().match(/^(`{3,})([^`]*)$/);
        if (openingFence) {
          const fence = openingFence[1]!;
          const content: string[] = [];
          index += 2;
          while (index < lines.length && lines[index]!.trim() !== fence) {
            content.push(lines[index]!);
            index += 1;
          }
          terminalText = content.join('\n');
        }
        attachments.push({
          type: 'terminal-selection',
          terminalName: terminalMatch[1]!,
          text: terminalText || undefined,
        });
        continue;
      }

      const editorTextMatch = trimmedLine.match(
        /^\[(Unsaved selection|Unsaved buffer) from (.+) lines (\d+)-(\d+)(; truncated)?\]$/
      );
      if (editorTextMatch) {
        flushTextBuffer();
        let language = 'text';
        let editorText: string | undefined;
        const openingFence = lines[index + 1]?.trim().match(/^(`{3,})([^`]*)$/);

        if (openingFence) {
          const fence = openingFence[1]!;
          language = openingFence[2]!.trim() || 'text';
          const content: string[] = [];
          index += 2;
          while (index < lines.length && lines[index]!.trim() !== fence) {
            content.push(lines[index]!);
            index += 1;
          }
          editorText = content.join('\n');
        }

        attachments.push({
          type: 'editor-text',
          filename: editorTextMatch[2]!,
          kind: editorTextMatch[1] === 'Unsaved selection' ? 'selection' : 'dirty-buffer',
          language,
          lineRange: {
            startLine: Number(editorTextMatch[3]),
            endLine: Number(editorTextMatch[4]),
          },
          text: editorText,
          truncated: Boolean(editorTextMatch[5]),
        });
        continue;
      }

      const attachment = parseUserMessageAttachmentLine(
        trimmedLine,
        (standaloneReference && trimmedLine === normalized.trim()) || index >= trailingPathStart
      );
      if (attachment) {
        flushTextBuffer();
        attachments.push(attachment);
        continue;
      }
    }

    textBuffer.push(line);
    if (trimmedLine.startsWith('```')) {
      inCodeFence = !inCodeFence;
    }
  }

  flushTextBuffer();

  return { messageTexts, attachments };
}

function parseUserMessageAttachmentLine(
  line: string,
  allowStandaloneFileReference: boolean
): MessageAttachment | null {
  if (!line) return null;
  const database = parseDatabaseAttachmentReference(line);
  if (database)
    return {
      type: 'file-reference',
      path: database.path,
      database: database.database,
      isDirectory: false,
    };

  if (line.startsWith('[Selection from ') && !line.startsWith('[Selection from terminal')) {
    const selectionRef = parseSelectionReference(line);
    if (selectionRef) {
      return {
        type: 'file-selection',
        filename: selectionRef.path!,
        lineRanges: selectionRef.lineRanges,
      };
    }
  }

  if (line.startsWith('[Active file:')) {
    const match = line.match(/^\[Active file: (.+?)\]/);
    if (match) {
      return {
        type: 'file-reference',
        path: match[1]!,
        isDirectory: false,
      };
    }
  }

  if (line.startsWith('[Attached file:')) {
    const match = line.match(/^\[Attached file: (.+?)\]$/);
    if (match) {
      return {
        type: 'file-reference',
        path: match[1]!,
        isDirectory: /[/\\]$/.test(match[1]!),
      };
    }
  }

  // @ tokens belong to the prompt body unless backed by a separate attachment.
  // This includes standalone mentions and scoped package names.
  if (hasMentionReference(line)) {
    return null;
  }

  if (allowStandaloneFileReference) {
    return {
      type: 'file-reference',
      path: line,
      isDirectory: line.endsWith('/'),
    };
  }

  return null;
}

function hasMentionReference(line: string): boolean {
  const match = line.match(/(^|[\s(])@([^\s@)]+?\/?)(?=$|[\s),.:;!?])/);
  return match !== null;
}

function isStandaloneFileReference(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.startsWith('[')) return false;
  if (trimmed.includes('\n')) return false;
  if (trimmed.length <= 1 || trimmed.length > 300) return false;
  if (/(?:^|\s)[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false;
  if (
    splitExternalLinkText(trimmed).some(
      (segment) => segment.type === 'external-link' && segment.kind === 'git'
    )
  ) {
    return false;
  }
  if (/\[\d+\/\d+\]/.test(trimmed)) return false;
  if (/["'{}[\],<>|]/.test(trimmed) || trimmed.includes('>')) return false;
  // A lone trailing backslash is not enough evidence of a directory path.
  if (/^[^/\\]+\\$/.test(trimmed)) return false;

  const normalizedInput = trimmed.replace(/\\/g, '/');
  if (/:\d+(?::\d+)?$/.test(normalizedInput)) return false;
  const hasTrailingSlash = normalizedInput.endsWith('/');
  const normalized = normalizePath(trimmed);
  const hasFileLikeExtension = /\.[^\s/.]{1,16}$/.test(normalized);
  if (/\s\/|\/\s/.test(normalized)) return false;
  if (isAbsolutePath(normalized)) {
    return hasTrailingSlash || hasFileLikeExtension;
  }
  // Whitespace in an unrooted relative path is ambiguous with prose mentioning a path.
  // Keep it as text unless an explicit attachment marker supplies the path.
  if (/\s/.test(trimmed) && !/^(?:~|\.\.?)\//.test(normalizedInput)) {
    return false;
  }
  if (hasTrailingSlash) {
    return normalizedInput.includes('/') || /^[A-Za-z0-9_.-]+\/$/.test(normalizedInput);
  }
  if (normalized.includes('/')) return true;
  if (trimmed.includes(' ')) return false;
  if (/^\.[A-Za-z0-9][\w.-]*$/.test(trimmed)) return true;
  if (/^LICENSE(?:[._-][A-Za-z0-9.-]+)?$/i.test(trimmed)) return true;
  return /^\w[\w.-]*\.\w{1,12}$/.test(trimmed);
}
