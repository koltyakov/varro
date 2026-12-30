import { storePath } from '@solidjs/signals';
import { client } from './client';
import { setState, state } from './state';

/** Sets or removes the ToDo mark that every window shares. Rejects if the change was not stored. */
export async function setSessionTodo(
  sessionId: string,
  todo: boolean,
  directory = state.sessions.find((session) => session.id === sessionId)?.directory
) {
  const todoSessionIds = await client.varro.session.setTodo(sessionId, todo, { directory });
  setState(storePath('todoSessionIds', todoSessionIds));
}
