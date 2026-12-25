/* oxlint-disable anti-slop/no-unknown-parameters -- Tool parts come from untrusted server payloads and are narrowed here. */
import { asRecord, isNumber } from '../shared/type-utils';
import type { UnknownRecord } from '../shared/type-utils';

const QUESTION_TOOL = 'question';
/**
 * Nobody reads and answers a question faster than this. Steps with less time left after the model
 * stopped streaming are skipped, which spares the local report most of its tool result reads.
 */
const MIN_QUESTION_WAIT_MS = 1_000;

type Interval = [start: number, end: number];

/**
 * Milliseconds of a step spent only waiting for question answers. Time when another tool ran or
 * the model was still streaming is work, so it is never part of the wait.
 *
 * `QUESTION_WAIT_WORKER` repeats this for the local database. Keep both in step.
 */
export function questionWaitMs(
  parts: unknown,
  startedAt: number | null,
  completedAt: number | null,
  streamedAt: number | null
): number {
  if (!Array.isArray(parts) || startedAt === null || completedAt === null) return 0;
  if (completedAt - Math.max(startedAt, streamedAt ?? startedAt) < MIN_QUESTION_WAIT_MS) return 0;
  const waits: Interval[] = [];
  const work: Interval[] = [];
  const add = (target: Interval[], start: number, end: number) => {
    const from = Math.max(start, startedAt);
    const to = Math.min(end, completedAt);
    if (to > from) target.push([from, to]);
  };
  for (const value of parts) {
    const part = asRecord(value);
    const time = asRecord(asRecord(part?.state)?.time);
    if (part?.type !== 'tool' || !isNumber(time?.start)) continue;
    // A call without an end was still open when the step ended.
    add(
      part.tool === QUESTION_TOOL ? waits : work,
      time.start,
      isNumber(time.end) ? time.end : completedAt
    );
  }
  if (!waits.length) return 0;
  if (streamedAt !== null) add(work, startedAt, streamedAt);
  return coveredMs([...waits, ...work]) - coveredMs(work);
}

function coveredMs(intervals: Interval[]): number {
  let total = 0;
  let until = -Infinity;
  for (const [start, end] of intervals.toSorted((left, right) => left[0] - right[0])) {
    total += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return total;
}

/** Tool names and run times of a message that asked a question, or nothing for any other message. */
export function questionTimingParts(parts: readonly unknown[]): UnknownRecord[] {
  const tools = parts.flatMap((value) => {
    const part = asRecord(value);
    return part?.type === 'tool' ? [part] : [];
  });
  if (!tools.some((part) => part.tool === QUESTION_TOOL)) return [];
  return tools.map((part) => ({
    type: 'tool',
    tool: part.tool,
    state: { time: asRecord(part.state)?.time },
  }));
}

/** Reads question waits inside the usage worker, which cannot import `questionWaitMs`. */
export const QUESTION_WAIT_WORKER = String.raw`
const coveredMs = (intervals) => {
  let total = 0;
  let until = -Infinity;
  for (const [start, end] of intervals.toSorted((left, right) => left[0] - right[0])) {
    total += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return total;
};
// Name, run start, start without a recorded run (migrated V1 calls), end.
const V1_TOOL_FIELDS = "'$.tool', '$.state.time.start', '$.state.time.start', '$.state.time.end'";
const V2_TOOL_FIELDS = "'$.name', '$.time.ran', '$.time.created', '$.time.completed'";
// Most messages ask nothing. Find the few that do without decoding every tool result.
const ASKED_SQL = {
  part: "SELECT 1 FROM part p WHERE p.message_id = ? AND octet_length(p.data) <= ? AND instr(p.data, '\"question\"') > 0 AND json_valid(p.data) LIMIT 1",
  session_part: "SELECT 1 FROM session_part p WHERE p.message_id = ? AND p.type = 'tool' AND octet_length(p.data) <= ? AND instr(p.data, '\"question\"') > 0 AND json_valid(p.data) LIMIT 1",
};
const TOOLS_SQL = {
  part: "SELECT json_extract(p.data, " + V1_TOOL_FIELDS + ") AS fields FROM part p WHERE p.message_id = ? AND CASE WHEN json_valid(p.data) THEN json_extract(p.data, '$.type') END = 'tool'",
  session_part: "SELECT CASE WHEN json_valid(p.data) THEN json_extract(p.data, " + V2_TOOL_FIELDS + ") END AS fields FROM session_part p WHERE p.message_id = ? AND p.type = 'tool'",
  // Older V2 messages hold their tool calls inline instead of in session_part.
  inline: "SELECT json_extract(c.value, " + V2_TOOL_FIELDS + ") AS fields FROM session_message m, json_each(m.data, '$.content') c WHERE m.id = ? AND CASE WHEN c.type = 'object' THEN json_extract(c.value, '$.type') END = 'tool'",
};
class QuestionWaitReader {
  constructor(database, tables, maxPartBytes) {
    this.database = database;
    this.tables = tables;
    this.maxPartBytes = maxPartBytes;
    this.statements = new Map();
  }
  statement(sql) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.database.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }
  tools(row) {
    const table = row.version === 1 ? 'part' : 'session_part';
    const source = this.tables.has(table) && this.statement(ASKED_SQL[table]).get(row.messageID, this.maxPartBytes)
      ? table
      : row.inlineQuestion ? 'inline' : null;
    if (!source) return [];
    return this.statement(TOOLS_SQL[source]).all(row.messageID).flatMap((tool) => tool.fields === null ? [] : [JSON.parse(tool.fields)]);
  }
  read(row, startedAt, completedAt) {
    if (startedAt === null || completedAt === null || completedAt <= startedAt) return 0;
    // Archives keep the wait itself because cleanup deletes the tool calls with the session.
    if (row.version === 0) return Math.min(nonnegativeNumber(row.questionWait), completedAt - startedAt);
    const streamed = numberValue(row.streamed);
    if (completedAt - Math.max(startedAt, streamed ?? startedAt) < ${MIN_QUESTION_WAIT_MS}) return 0;
    const waits = [];
    const work = [];
    const add = (target, start, end) => {
      const from = Math.max(start, startedAt);
      const to = Math.min(end, completedAt);
      if (to > from) target.push([from, to]);
    };
    for (const [name, ran, created, completed] of this.tools(row)) {
      const start = numberValue(ran) ?? numberValue(created);
      if (start === null) continue;
      // A call without an end was still open when the step ended.
      add(name === 'question' ? waits : work, start, numberValue(completed) ?? completedAt);
    }
    if (!waits.length) return 0;
    if (streamed !== null) add(work, startedAt, streamed);
    return coveredMs([...waits, ...work]) - coveredMs(work);
  }
}
`;
