import { setTimeout as delay } from 'node:timers/promises';
import type { OpenCodeServer } from './server';
import type { ChatModelSelection } from '../shared/protocol';
import { asRecord, isString } from '../shared/type-utils';
import { tracePrompt, type PromptTraceContext } from './prompt-trace';

type GenerationServer = Pick<OpenCodeServer, 'request'> &
  Partial<Pick<OpenCodeServer, 'apiVersion'>>;
const GENERATE_PATHS = ['/api/experimental/generate/text', '/api/experimental/generate'];

/** V2.4+ can resolve a generation request before its base location's plugins have loaded. */
async function waitForBaseModel(
  server: GenerationServer,
  directory: string,
  model: ChatModelSelection,
  signal: AbortSignal,
  quietFailures?: boolean
): Promise<boolean> {
  const timeout = AbortSignal.timeout(5_000);
  const probe = AbortSignal.any([signal, timeout]);
  try {
    for (let pause = 100; ; pause = Math.min(pause * 2, 1_000)) {
      await delay(pause, undefined, { signal: probe });
      const catalog = asRecord(
        await server.request('GET', '/api/model?types=chat', undefined, {
          directory,
          signal: probe,
          maxResponseBytes: 4 * 1024 * 1024,
          quietFailures,
        })
      );
      probe.throwIfAborted();
      if (!Array.isArray(catalog?.data)) return false;
      if (
        catalog.data.some((entry) => {
          const item = asRecord(entry);
          return (
            item?.providerID === model.providerID &&
            item.id === model.modelID &&
            item.enabled !== false
          );
        })
      )
        return true;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) return false;
    throw error;
  }
}

/** Null means no generation was admitted and the caller can use a helper session. */
export async function tryGenerateOneShot(
  server: GenerationServer,
  input: {
    prompt: string;
    model: ChatModelSelection | null;
    directory?: string;
    signal: AbortSignal;
    maxResponseBytes?: number;
    trace?: PromptTraceContext;
    /** The caller logs its own outcome. Expected failures do not log transport warnings. */
    quietFailures?: boolean;
    /** Recheck ownership before one more admission attempt for the same model and prompt. */
    retryModelAdmission?: { baseDirectory: string; isCurrent: () => Promise<boolean> };
  }
): Promise<{ text: string } | null> {
  if (server.apiVersion !== 2) return null;
  input.signal.throwIfAborted();
  let specification;
  try {
    specification = await server.request('GET', '/openapi.json', undefined, {
      signal: input.signal,
      maxResponseBytes: 4 * 1024 * 1024,
      quietFailures: input.quietFailures,
    });
  } catch (error) {
    if (error instanceof Error && /^404\b/.test(error.message)) return null;
    throw error;
  }
  const paths = asRecord(asRecord(specification)?.paths);
  const generatePath = GENERATE_PATHS.find((path) => asRecord(asRecord(paths?.[path])?.post));
  if (!generatePath) return null;
  input.signal.throwIfAborted();
  const options: NonNullable<Parameters<OpenCodeServer['request']>[3]> = {
    directory: input.directory,
    signal: input.signal,
  };
  if (input.quietFailures) options.quietFailures = true;
  if (input.maxResponseBytes) options.maxResponseBytes = input.maxResponseBytes;
  const prompt = input.trace
    ? await tracePrompt(server, {
        ...input.trace,
        prompt: input.prompt,
        directory: input.directory,
        signal: input.signal,
      })
    : input.prompt;
  const model = input.model
    ? { providerID: input.model.providerID, id: input.model.modelID, variant: input.model.variant }
    : null;
  let retry = input.retryModelAdmission;
  let response;
  while (true) {
    input.signal.throwIfAborted();
    try {
      response = await server.request('POST', generatePath, { prompt, model }, options);
      break;
    } catch (error) {
      input.signal.throwIfAborted();
      // Only these exact model lookup failures establish that no provider was contacted.
      if (
        !input.model ||
        !(error instanceof Error) ||
        (error.message !==
          `400 Model unavailable: ${input.model.providerID}/${input.model.modelID}` &&
          error.message !== `404 Model not found: ${input.model.providerID}/${input.model.modelID}`)
      )
        throw error;
      if (
        !retry ||
        !(await waitForBaseModel(
          server,
          retry.baseDirectory,
          input.model,
          input.signal,
          input.quietFailures
        )) ||
        !(await retry.isCurrent())
      )
        return null;
      retry = undefined;
    }
  }
  input.signal.throwIfAborted();
  const data = asRecord(asRecord(response)?.data);
  if (!isString(data?.text))
    throw new Error('OpenCode returned an invalid one-shot generation response');
  return { text: data.text };
}

/** Parses model output as JSON, tolerating a surrounding Markdown code fence. */
// oxlint-disable-next-line anti-slop/no-unknown-returns -- Callers decode the untrusted model output before use.
export function parseJsonObject(text: string): unknown | null {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  try {
    // SAFETY: Widening the parsed value to unknown forces callers to validate it.
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}
