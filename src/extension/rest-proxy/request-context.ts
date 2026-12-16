import { AsyncLocalStorage } from 'node:async_hooks';
import type { OpenCodeServer } from '../server';
import type { ApiRequestPayload, RestProxyCallbacks } from './types';

export class RequestScope {
  readonly directory = new AsyncLocalStorage<string | undefined>();
  constructor(private readonly callbacks: Pick<RestProxyCallbacks, 'server'>) {}
  request(...args: Parameters<OpenCodeServer['request']>): ReturnType<OpenCodeServer['request']> {
    const [method, path, body, options] = args;
    const directory = options?.directory ?? this.directory.getStore();
    if (!directory) return this.callbacks.server.request(...args);
    return this.callbacks.server.request(method, path, body, { ...options, directory });
  }
}
export interface RouteContext {
  payload: ApiRequestPayload;
  method: string;
  requestPathname: string;
  requestGeneration: number;
  directSessionID: string | undefined;
  explicitWorkspaceDirectory: string | null;
  scopedWorkspaceDirectory: string | null | undefined;
  requestSignal: AbortSignal | undefined;
}
// Match synchronously in route order. Only the winning route starts work, so
// an unrelated endpoint never yields between authorization and dispatch.
export type RouteHandler = () => void | Promise<void>;
