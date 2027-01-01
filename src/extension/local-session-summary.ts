/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters -- Worker messages are untrusted and normalized before use. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { SessionMessageInfo } from '@opencode/client';
import { resolveOpenCodeDataDirectory } from './opencode-data-directory';
import type { ContextCharacterCounts } from '../shared/context-breakdown';
import { asRecord } from '../shared/type-utils';
import type { OpenCodeApiVersion } from './opencode-connection';
import type { OpenCodeV2SessionState } from './opencode/v2/session-state';
import {
  addV2StepFiles,
  findV2StepPlacement,
  hasV2StepFiles,
  STEP_FILES_PROVIDER_ID,
} from './opencode/v2/step-files';
import { logger } from './logger';
import { resolveMessageDirectories, type SessionPlacement } from './session-placement';
import { SESSION_FILE_CHANGE_TOOLS } from './session-summary';
import { SessionSummaryCooldowns } from './session-summary-cooldowns';

const LOCAL_SESSION_SUMMARY_TIMEOUT_MS = 2_000;
const LOCAL_SESSION_SUMMARY_MAX_SESSIONS = 10_000;
const LOCAL_SESSION_SUMMARY_MAX_MESSAGES = 100_000;
const LOCAL_SESSION_SUMMARY_MAX_PARTS = 250_000;
const LOCAL_SESSION_SUMMARY_MAX_ROW_BYTES = 64 * 1024 * 1024;
const LOCAL_SESSION_SUMMARY_MAX_DATA_BYTES = 128 * 1024 * 1024;
// The API can succeed after a local size failure. Skip only the failed database
// read while allowing those successful API summaries to continue refreshing.
const localLimits = new SessionSummaryCooldowns();

export type LocalSessionSummaryData = {
  messages: unknown[];
  metadata?: unknown;
  subagentHistoryLimited?: boolean;
  contextCharacters?: ContextCharacterCounts;
  contextInputTokens?: number;
  descendants: Array<{
    id: string;
    tokens: unknown;
    messages: unknown[];
    contextCharacters?: ContextCharacterCounts;
    contextInputTokens?: number;
  }>;
};

export async function readLocalSessionSummary(
  sessionID: string,
  databasePath = process.env.OPENCODE_DB ?? join(resolveOpenCodeDataDirectory(), 'opencode.db'),
  apiVersion: OpenCodeApiVersion = 1,
  annotations?: OpenCodeV2SessionState
): Promise<LocalSessionSummaryData | null> {
  const key = JSON.stringify([databasePath, apiVersion, sessionID]);
  if (localLimits.get(key)) return null;
  const fallback = (reason: string) =>
    logger.warn(`Local session summary unavailable for ${sessionID}; using API: ${reason}`, {
      databasePath,
      nodeVersion: process.version,
      platform: process.platform,
    });
  if (!existsSync(databasePath)) {
    fallback('Database file not found');
    return null;
  }

  const result = await new Promise<LocalSessionSummaryData | null>((resolve) => {
    const worker = new Worker(LOCAL_SESSION_SUMMARY_WORKER, {
      eval: true,
      workerData: {
        databasePath,
        sessionID,
        apiVersion,
        fileChangeTools: SESSION_FILE_CHANGE_TOOLS,
        stepFilesProvider: STEP_FILES_PROVIDER_ID,
        maxSessions: LOCAL_SESSION_SUMMARY_MAX_SESSIONS,
        maxMessages: LOCAL_SESSION_SUMMARY_MAX_MESSAGES,
        maxParts: LOCAL_SESSION_SUMMARY_MAX_PARTS,
        maxRowBytes: LOCAL_SESSION_SUMMARY_MAX_ROW_BYTES,
        maxDataBytes: LOCAL_SESSION_SUMMARY_MAX_DATA_BYTES,
      },
    });
    let settled = false;
    const finish = (summary: LocalSessionSummaryData | null, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (reason) fallback(reason);
      void worker
        .terminate()
        .catch(() => 0)
        .then(() => resolve(summary));
    };
    const timeout = setTimeout(
      () => finish(null, 'Database worker timed out after 2 seconds'),
      LOCAL_SESSION_SUMMARY_TIMEOUT_MS
    );

    worker.once('message', (value: unknown) => {
      const summary = normalizeLocalSessionSummary(value, sessionID);
      const record = asRecord(value);
      const reason = record?.fallbackReason;
      if (!settled && record?.sizeLimited === true) localLimits.remember(key);
      finish(
        summary,
        summary
          ? undefined
          : typeof reason === 'string'
            ? reason
            : 'Worker returned an invalid summary'
      );
    });
    worker.once('error', (error) =>
      finish(null, error instanceof Error ? error.message : String(error))
    );
    worker.once('exit', (code) => {
      finish(null, `Worker exited without a summary with code ${code}`);
    });
  });
  if (result && apiVersion === 2 && annotations) {
    const local = await annotations.read(sessionID);
    // Match the v2 adapter's metadata override, rather than merging removed pause entries back in.
    if (Object.hasOwn(local, 'metadata')) result.metadata = local.metadata;
  }
  return result;
}

function normalizeLocalSessionSummary(
  value: unknown,
  sessionID: string
): LocalSessionSummaryData | null {
  const record = asRecord(value);
  if (!record || !Array.isArray(record.messages) || !Array.isArray(record.descendants)) return null;

  const descendants: LocalSessionSummaryData['descendants'] = [];
  for (const candidate of record.descendants) {
    const descendant = asRecord(candidate);
    if (!descendant || typeof descendant.id !== 'string' || !Array.isArray(descendant.messages)) {
      return null;
    }
    addStepFiles(descendant.messages, descendant.stepHistory, descendant.id);
    const normalized: LocalSessionSummaryData['descendants'][number] = {
      id: descendant.id,
      tokens: descendant.tokens,
      messages: descendant.messages,
    };
    const characters = normalizeContextCharacterCounts(descendant.contextCharacters);
    const inputTokens = normalizeNonnegativeNumber(descendant.contextInputTokens);
    if (characters) normalized.contextCharacters = characters;
    if (inputTokens !== undefined) normalized.contextInputTokens = inputTokens;
    descendants.push(normalized);
  }
  addStepFiles(record.messages, record.stepHistory, sessionID);
  const result: LocalSessionSummaryData = {
    messages: record.messages,
    descendants,
  };
  if (record.subagentHistoryLimited === true) result.subagentHistoryLimited = true;
  if (record.metadata !== undefined) result.metadata = record.metadata;
  const characters = normalizeContextCharacterCounts(record.contextCharacters);
  const inputTokens = normalizeNonnegativeNumber(record.contextInputTokens);
  if (characters) result.contextCharacters = characters;
  if (inputTokens !== undefined) result.contextInputTokens = inputTokens;
  return result;
}

/** Adds the files of steps that ran shell commands, by the same rules as the transcript. */
function addStepFiles(messages: unknown[], stepHistory: unknown, sessionID: string) {
  const history = asRecord(stepHistory);
  if (!Array.isArray(history?.records) || typeof history.directory !== 'string') return;
  const placement: SessionPlacement = { directory: history.directory };
  if (typeof history.projectID === 'string') placement.projectID = history.projectID;
  if (typeof history.subpath === 'string') placement.subpath = history.subpath;
  // SAFETY: The worker returns only moves and completed assistant steps, with every field that the step-file readers use.
  const records = (history.records as SessionMessageInfo[]).toReversed();
  const directories = resolveMessageDirectories(records, placement.directory);
  const steps = new Map(records.filter(hasV2StepFiles).map((step) => [step.id, step]));
  for (const value of messages) {
    const message = asRecord(value);
    const id = asRecord(message?.info)?.id;
    const step = typeof id === 'string' ? steps.get(id) : undefined;
    if (!step || !Array.isArray(message?.parts)) continue;
    addV2StepFiles(
      message.parts,
      step,
      sessionID,
      findV2StepPlacement(directories.get(step.id), placement, records)
    );
  }
}

function normalizeNonnegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function normalizeContextCharacterCounts(value: unknown): ContextCharacterCounts | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const system = normalizeNonnegativeNumber(record.system);
  const user = normalizeNonnegativeNumber(record.user);
  const assistant = normalizeNonnegativeNumber(record.assistant);
  const tool = normalizeNonnegativeNumber(record.tool);
  if (system === undefined || user === undefined || assistant === undefined || tool === undefined) {
    return undefined;
  }
  return { system, user, assistant, tool };
}

const LOCAL_SESSION_SUMMARY_WORKER = String.raw`
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');

const requiredColumns = {
  session: [
    'id',
    'parent_id',
    'tokens_input',
    'tokens_output',
    'tokens_reasoning',
    'tokens_cache_read',
    'tokens_cache_write',
  ],
  message: ['id', 'session_id', 'time_created', 'data'],
  part: ['id', 'message_id', 'session_id', 'data'],
};
const tree = [
  'WITH RECURSIVE tree(id) AS (',
  'SELECT id FROM session WHERE id = ?',
  'UNION SELECT session.id FROM session JOIN tree ON session.parent_id = tree.id',
  ')',
].join(' ');

const hasSchema = (database) =>
  Object.entries(requiredColumns).every(([table, required]) => {
    const columns = new Set(database.prepare('PRAGMA table_info(' + table + ')').all().map((row) => row.name));
    return required.every((column) => columns.has(column));
  });

class SummaryLimitError extends Error {}
const parseData = (row) => {
  if (typeof row.data !== 'string') throw new Error('Local session row contains invalid JSON');
  if (Buffer.byteLength(row.data) > workerData.maxRowBytes) {
    throw new SummaryLimitError('Local session row exceeds the size limit');
  }
  const data = JSON.parse(row.data);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Local session row contains invalid JSON');
  }
  return data;
};

const contextCharacters = () => ({ system: 0, user: 0, assistant: 0, tool: 0 });
const projectDiff = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return {
    file: value.file,
    additions: value.additions,
    deletions: value.deletions,
    added: value.added,
    removed: value.removed,
    status: value.status,
  };
};
const projectInfo = (value) => {
  const result = {};
  for (const key of ['role', 'parentID', 'mode', 'providerID', 'modelID', 'variant', 'time', 'tokens', 'cost']) {
    if (value[key] !== undefined) result[key] = value[key];
  }
  if (value.summary && typeof value.summary === 'object') {
    result.summary = {};
    if (value.summary.diffs !== undefined) {
      result.summary.diffs = Array.isArray(value.summary.diffs)
        ? value.summary.diffs.map(projectDiff)
        : value.summary.diffs;
    }
    if (value.summary.diffsOmitted !== undefined) result.summary.diffsOmitted = value.summary.diffsOmitted;
    if (value.summary.diffsTruncated !== undefined) result.summary.diffsTruncated = value.summary.diffsTruncated;
  }
  return result;
};
const FILE_KEYS = ['relativePath', 'file', 'path', 'filePath', 'filepath', 'filename'];
const projectFile = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const result = {};
  for (const key of [...FILE_KEYS, 'additions', 'deletions', 'linesAdded', 'linesRemoved', 'added', 'removed']) {
    if (value[key] !== undefined) result[key] = value[key];
  }
  return result;
};
const projectFileSource = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const result = {};
  for (const key of [...FILE_KEYS, 'additions', 'deletions', 'linesAdded', 'linesRemoved']) {
    if (value[key] !== undefined) result[key] = value[key];
  }
  if (Array.isArray(value.files)) result.files = value.files.map(projectFile);
  return result;
};
const projectPart = (value, root) => {
  if (value.type === 'patch') return { type: 'patch', files: value.files };
  if (value.type !== 'tool') return null;
  // Descendant context is already counted. Send only tools that can contribute edits.
  if (!root && !Array.isArray(value.state?.metadata?.files) &&
      !(typeof value.tool === 'string' && workerData.fileChangeTools.has(value.tool.trim().toLowerCase().split('.').pop()))) {
    return null;
  }
  return {
    type: 'tool',
    tool: value.tool,
    state: {
      status: value.state?.status,
      input: projectFileSource(value.state?.input),
      metadata: projectFileSource(value.state?.metadata),
    },
  };
};
const addPartContext = (target, role, value, outputLength) => {
  if (role === 'user') {
    if (value.type === 'text') target.user += typeof value.text === 'string' ? value.text.length : 0;
    if (value.type === 'file') target.user += value.source?.text?.value?.length || 0;
    if (value.type === 'agent') target.user += value.source?.value?.length || 0;
    return;
  }
  if (role !== 'assistant') return;
  if (value.type === 'text' || value.type === 'reasoning') {
    target.assistant += typeof value.text === 'string' ? value.text.length : 0;
    return;
  }
  if (value.type !== 'tool' || !value.state || typeof value.state !== 'object') return;
  const input = value.state.input && typeof value.state.input === 'object' && !Array.isArray(value.state.input)
    ? Object.keys(value.state.input).length * 16
    : 0;
  target.tool += input + (outputLength || 0);
};

// Count text inside SQLite. File attachments, tool output and progress logs must not
// cross into the worker or consume the budget for edit metadata and usage records.
const v1PartColumns =
  "json_remove(data, '$.state.output', '$.state.raw', '$.state.error', '$.state.attachments', '$.state.metadata.output', '$.url') AS data," +
  " CASE json_extract(data, '$.state.status')" +
  " WHEN 'completed' THEN length(json_extract(data, '$.state.output'))" +
  " WHEN 'pending' THEN length(json_extract(data, '$.state.raw'))" +
  " WHEN 'error' THEN length(json_extract(data, '$.state.error')) END AS outputLength";
const v2PartColumns = (data, type) =>
  "CASE WHEN " + type + " = 'tool' THEN json_remove(" + data +
  ", '$.state.content', '$.state.metadata.output', '$.state.attachments', '$.state.error') ELSE " + data + " END AS data," +
  " CASE WHEN " + type + " = 'tool' THEN" +
  " (CASE WHEN json_extract(" + data + ", '$.state.status') = 'error'" +
  " THEN coalesce(length(json_extract(" + data + ", '$.state.error.message')),0) ELSE 0 END)" +
  " + coalesce((SELECT sum(CASE WHEN item.type = 'object' AND json_extract(item.value, '$.type') = 'text'" +
  " AND json_type(item.value, '$.text') = 'text' THEN length(json_extract(item.value, '$.text')) END)" +
  " FROM json_each(" + data + ", '$.state.content') item),0) END AS outputLength";

// The root gets first use of one bounded read budget. Discard a half-read child
// but retain its session-level token snapshot and flag the missing history.
const readTree = (sessions, readHistory, metadataJSON = null) => {
  const metadata = metadataJSON === null ? undefined : parseData({ data: metadataJSON });
  const budget = {
    bytes: workerData.maxDataBytes - (metadataJSON ? Buffer.byteLength(metadataJSON) : 0),
    messages: workerData.maxMessages,
    parts: workerData.maxParts,
    read(row, parts = 0, messages = 0) {
      this.messages -= messages;
      this.bytes -= typeof row.data === 'string' ? Buffer.byteLength(row.data) : 0;
      if (this.messages < 0) throw new SummaryLimitError('Local session exceeds the message limit');
      if (this.bytes < 0) throw new SummaryLimitError('Local session exceeds the data limit');
      // An inline array that cannot fit is never expanded. Leave room for smaller siblings.
      if (parts > this.parts) throw new SummaryLimitError('Local session exceeds the part limit');
      this.parts -= parts;
      return parseData(row);
    },
  };
  const root = readHistory(workerData.sessionID, budget);
  const descendants = [];
  let subagentHistoryLimited = false;
  for (const session of sessions) {
    if (session.id === workerData.sessionID) continue;
    const tokens = {
      input: session.tokens_input, output: session.tokens_output, reasoning: session.tokens_reasoning,
      cache: { read: session.tokens_cache_read, write: session.tokens_cache_write },
    };
    let history;
    if (budget.messages >= 0 && budget.bytes >= 0) {
      try {
        history = readHistory(session.id, budget);
      } catch (error) {
        if (!(error instanceof SummaryLimitError)) throw error;
      }
    }
    if (!history) subagentHistoryLimited = true;
    const useSnapshot = workerData.apiVersion === 1 &&
      tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write > 0;
    const messages = history?.messages ?? [];
    descendants.push({
      id: session.id, tokens, ...history,
      // A v1 usage snapshot replaces token reads, but contains no file paths.
      messages: useSnapshot ? messages.filter((message) => message.parts.length || message.info.summary) : messages,
    });
  }
  return { ...root, metadata, descendants, subagentHistoryLimited };
};

const readV1 = (database) => {
  if (!hasSchema(database)) return { fallbackReason: 'Unsupported OpenCode v1 database schema' };
  const sessions = database.prepare(
    tree +
      ' SELECT session.id, session.tokens_input, session.tokens_output, session.tokens_reasoning,' +
      ' session.tokens_cache_read, session.tokens_cache_write' +
      ' FROM session JOIN tree ON session.id = tree.id LIMIT ?'
  ).all(workerData.sessionID, workerData.maxSessions + 1);
  if (!sessions.length) return { fallbackReason: 'Session not found in the local v1 database' };
  if (sessions.length > workerData.maxSessions) throw new SummaryLimitError('Local session exceeds the session limit');
  // Joining the recursive tree directly can scan the machine-wide message and part tables.
  const rows = database.prepare(
    'SELECT id,data FROM message WHERE session_id = ? ORDER BY time_created,id LIMIT ?'
  );
  const parts = database.prepare(
    'SELECT id,message_id,' + v1PartColumns + ' FROM part WHERE session_id = ? ORDER BY message_id,id LIMIT ?'
  );
  return readTree(sessions, (id, budget) => {
    const messages = new Map();
    const context = contextCharacters();
    let inputTokens;
    for (const row of rows.iterate(id, budget.messages + 1)) {
      const data = budget.read(row, 0, 1);
      if (data.role === 'assistant' && Number.isFinite(data.tokens?.input) && data.tokens.input > 0) {
        inputTokens = data.tokens.input;
      }
      if (data.role === 'user' && typeof data.system === 'string' && data.system.trim()) {
        context.system = data.system.trim().length;
      }
      messages.set(row.id, {
        info: { ...projectInfo(data), id: row.id, sessionID: id },
        parts: [],
      });
    }
    for (const row of parts.iterate(id, budget.parts + 1)) {
      const data = budget.read(row, 1);
      const message = messages.get(row.message_id);
      if (!message) continue;
      addPartContext(context, message.info.role, data, row.outputLength);
      const projected = projectPart(data, id === workerData.sessionID);
      if (projected) message.parts.push({
        ...projected, id: row.id, messageID: row.message_id, sessionID: id,
      });
    }
    return { messages: [...messages.values()], contextCharacters: context, contextInputTokens: inputTokens };
  });
};

const readV2 = (database) => {
  const required = {
    session_v2: ['id', 'parent_id', 'fork_session_id', 'revert', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write'],
    session_message: ['id', 'session_id', 'type', 'seq', 'data'],
  };
  if (!Object.entries(required).every(([table, columns]) => {
    const found = new Set(database.prepare('PRAGMA table_info(' + table + ')').all().map((row) => row.name));
    return columns.every((column) => found.has(column));
  })) return { fallbackReason: 'Unsupported OpenCode v2 database schema' };
  const sessionColumns = new Set(database.prepare('PRAGMA table_info(session_v2)').all().map((row) => row.name));
  const hasMetadata = sessionColumns.has('metadata');
  const hasPlacement = ['project_id', 'directory', 'path'].every((column) => sessionColumns.has(column));
  const sessions = database.prepare(
    'WITH RECURSIVE tree(id) AS (SELECT id FROM session_v2 WHERE id = ?' +
    ' UNION SELECT s.id FROM session_v2 s JOIN tree ON s.parent_id = tree.id)' +
    ' SELECT s.id,s.fork_session_id,s.revert,s.tokens_input,s.tokens_output,s.tokens_reasoning,' +
    ' s.tokens_cache_read,s.tokens_cache_write' + (hasPlacement ? ',s.project_id,s.directory,s.path' : '') +
    ' FROM session_v2 s JOIN tree ON s.id = tree.id LIMIT ?'
  ).all(workerData.sessionID, workerData.maxSessions + 1);
  if (!sessions.length) return { fallbackReason: 'Session not found in the local v2 database' };
  if (sessions.length > workerData.maxSessions) throw new SummaryLimitError('Local session exceeds the session limit');
  // Forks inherit earlier messages; staged reverts alter visible history. Let the API
  // resolve those boundaries rather than returning a partial or stale local summary.
  if (sessions.some((session) => session.fork_session_id || session.revert)) {
    return { fallbackReason: 'OpenCode v2 fork or revert history requires the API' };
  }
  // Only the root's pause metadata is used; do not materialize metadata for the entire descendant tree.
  const metadataJSON = hasMetadata
    ? database.prepare('SELECT metadata FROM session_v2 WHERE id = ?').get(workerData.sessionID).metadata
    : null;
  const partColumns = new Set(database.prepare('PRAGMA table_info(session_part)').all().map((row) => row.name));
  if (partColumns.size && !['message_id', 'session_id', 'ordinal', 'type', 'data'].every((column) => partColumns.has(column))) {
    return { fallbackReason: 'Unsupported OpenCode v2 stored-part schema' };
  }
  const storedRows = partColumns.size ? database.prepare(
    'SELECT message_id,ordinal,type,' + v2PartColumns('p.data', 'p.type') +
    ' FROM session_part p WHERE session_id = ? ORDER BY message_id,ordinal LIMIT ?'
  ) : null;
  const rows = database.prepare(
    "SELECT id,type,CASE type WHEN 'assistant' THEN json_remove(data, '$.content')" +
    " WHEN 'shell' THEN json_remove(data, '$.output') ELSE data END AS data," +
    " CASE WHEN type = 'assistant' THEN json_array_length(data, '$.content') END AS inlineCount," +
    " CASE WHEN type = 'shell' THEN length(json_extract(data, '$.output.output')) END AS outputLength" +
    " FROM session_message WHERE session_id = ? ORDER BY seq LIMIT ?"
  );
  const inlineRows = database.prepare(
    "SELECT " + v2PartColumns('part.value', "json_extract(part.value, '$.type')") +
    " FROM session_message m CROSS JOIN json_each(m.data, '$.content') part WHERE m.id = ? AND m.session_id = ?"
  );
  // No edit tool reports what a shell command changed. Only the step's own file list does.
  const stepRows = hasPlacement ? database.prepare(
    "SELECT id FROM session_message WHERE session_id = ? AND type = 'assistant'" +
    " AND json_extract(data, '$.model.providerID') = ? AND json_array_length(data, '$.snapshot.files') > 0"
  ) : null;
  const placements = new Map(sessions.map((session) => [session.id, {
    directory: session.directory, projectID: session.project_id, subpath: session.path,
  }]));
  const addContent = (content, outputLength, context, parts, root, stepTools) => {
    if (content.type === 'text' || content.type === 'reasoning') {
      context.assistant += typeof content.text === 'string' ? content.text.length : 0;
      return;
    }
    if (content.type !== 'tool') return;
    const state = content.state ?? {};
    const input = state.input && typeof state.input === 'object' ? Object.keys(state.input).length * 16 : 0;
    context.tool += input + (outputLength || 0);
    if (state.status === 'streaming') context.tool += typeof state.input === 'string' ? state.input.length : 0;
    if (stepTools && typeof content.name === 'string') {
      stepTools.push({
        type: 'tool', name: content.name,
        state: {
          status: state.status,
          input: { ...projectFileSource(state.input), command: state.input?.command, workdir: state.input?.workdir },
          metadata: projectFileSource(state.metadata),
        },
      });
    }
    const projected = projectPart({
      type: 'tool', tool: content.name === 'shell' ? 'bash' : content.name === 'subagent' ? 'task' : content.name,
      state,
    }, root);
    if (projected) parts.push(projected);
  };
  // The session/message/ordinal index supplies stored parts in order without a temp sort.
  return readTree(sessions, (id, budget) => {
    const messages = [];
    const context = contextCharacters();
    let inputTokens;
    let parent;
    const storedByMessage = new Map();
    const stepTools = new Map(
      (stepRows?.all(id, workerData.stepFilesProvider) ?? []).map((row) => [row.id, []])
    );
    const stepRecords = [];
    for (const row of storedRows?.iterate(id, budget.parts + 1) ?? []) {
      const content = budget.read(row, 1);
      if (content.type !== row.type || !['text', 'reasoning', 'tool'].includes(row.type)) {
        throw new Error('Malformed or unsupported OpenCode v2 stored part');
      }
      if ((row.type === 'text' || row.type === 'reasoning') && typeof content.text !== 'string') {
        throw new Error('Malformed OpenCode v2 stored text part');
      }
      if (row.type === 'tool' && (typeof content.name !== 'string' || !content.state || typeof content.state !== 'object' || Array.isArray(content.state))) {
        throw new Error('Malformed OpenCode v2 stored tool part');
      }
      let stored = storedByMessage.get(row.message_id);
      if (!stored) {
        stored = { ordinal: -1, parts: [] };
        storedByMessage.set(row.message_id, stored);
      }
      if (!Number.isSafeInteger(row.ordinal) || row.ordinal < 0 || row.ordinal <= stored.ordinal) {
        throw new Error('Malformed OpenCode v2 stored part ownership or ordinal');
      }
      stored.ordinal = row.ordinal;
      addContent(content, row.outputLength, context, stored.parts, id === workerData.sessionID, stepTools.get(row.message_id));
    }
    for (const row of rows.iterate(id, budget.messages + 1)) {
      const data = budget.read(row, row.inlineCount || 0, 1);
      const stored = storedByMessage.get(row.id);
      if (stored && row.type !== 'assistant') {
        throw new Error('OpenCode v2 stored part does not belong to its assistant message');
      }
      storedByMessage.delete(row.id);
      const user = row.type === 'user' || row.type === 'synthetic' || row.type === 'compaction';
      const assistant = row.type === 'assistant' || row.type === 'shell' || row.type === 'skill' ||
        (row.type === 'idle' && data.outcome === 'failed');
      // A session can move, and recorded files belong to the folder where their step ran.
      if (row.type === 'location-switched' && stepTools.size) stepRecords.push({ ...data, id: row.id, type: row.type });
      if (!user && !assistant) continue;
      if (row.type === 'user') parent = row.id;
      const info = {
        ...projectInfo(data), id: row.id, sessionID: id,
        role: user ? 'user' : 'assistant', parentID: assistant ? parent : undefined,
        providerID: data.model?.providerID, modelID: data.model?.id, variant: data.model?.variant,
      };
      if (row.type === 'skill' || row.type === 'idle') {
        info.time = { created: data.time?.created, completed: data.time?.created };
      }
      if (row.type === 'skill') context.tool += 16 + (typeof data.text === 'string' ? data.text.length : 0);
      if (row.type === 'shell') context.tool += 16 + (row.outputLength || 0);
      if (user && typeof data.text === 'string') context.user += data.text.length;
      if (row.type === 'assistant' && Number.isFinite(data.tokens?.input) && data.tokens.input > 0) {
        inputTokens = data.tokens.input;
      }
      // Older writers can leave inline content after the separately stored parts.
      const message = { info, parts: stored?.parts ?? [] };
      if (row.inlineCount) {
        for (const part of inlineRows.iterate(row.id, id)) {
          addContent(budget.read(part), part.outputLength, context, message.parts, id === workerData.sessionID, stepTools.get(row.id));
        }
      }
      if (stepTools.has(row.id) && data.time?.completed !== undefined) {
        stepRecords.push({
          id: row.id, type: row.type, model: data.model, time: data.time,
          snapshot: data.snapshot, content: stepTools.get(row.id),
        });
      }
      messages.push(message);
    }
    if (storedByMessage.size) {
      throw new Error('OpenCode v2 stored part has no assistant message or does not belong to its session');
    }
    const stepHistory = stepTools.size ? { ...placements.get(id), records: stepRecords } : undefined;
    return { messages, contextCharacters: context, contextInputTokens: inputTokens, stepHistory };
  }, metadataJSON);
};

try {
  const database = new DatabaseSync(workerData.databasePath, { readOnly: true });
  try {
    database.exec('BEGIN');
    parentPort.postMessage(workerData.apiVersion === 2 ? readV2(database) : readV1(database));
  } finally {
    database.close();
  }
} catch (error) {
  parentPort.postMessage({
    fallbackReason: error instanceof Error ? error.message : String(error),
    sizeLimited: error instanceof SummaryLimitError,
  });
}
`;
