import type { Message, Part } from '../types';

export const PLAN_IMPLEMENTATION_PROMPT =
  'Implement the plan from your last response in the current workspace. Make the code changes instead of revising the plan.';

/** The Implement plan button's own prompt. It continues the planning turn instead of starting one. */
export function isPlanImplementationMessage(info: Message, parts: readonly Part[]): boolean {
  return (
    info.role === 'user' &&
    info.agent === 'build' &&
    parts.length === 1 &&
    parts[0]?.type === 'text' &&
    !parts[0].synthetic &&
    !parts[0].ignored &&
    parts[0].text === PLAN_IMPLEMENTATION_PROMPT
  );
}
