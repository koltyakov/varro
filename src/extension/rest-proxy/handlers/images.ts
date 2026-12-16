/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- REST payloads are untrusted and validated against endpoint contracts before use. */

import { isSafePersistedSessionId, VARRO_API_ENDPOINTS } from '../../../shared/protocol';
import { projectPartAttachments } from '../../message-content';
import { loadStepFileDetails } from '../../opencode/v2/step-files';
import { isStepFilesTool } from '../../../shared/tool-normalization';
import type { ImageThumbnails } from '../../thumbnails/image-thumbnails';
import type { RemoteImages } from '../../remote-images';
import type { LocalImages } from '../../local-images';
import { parseLocalImagePath } from '../../../shared/local-images';
import { readExtensionConfigState } from '../../extension-config';
import { asRecord } from '../../sidebar-provider-utils';
import { projectPartFileLists } from '../../util/summary-projection';
import type { RestProxyCallbacks } from '../types';
import type { SessionCatalog } from '../session-catalog';
import { SESSION_MESSAGE_FALLBACK_MAX_BYTES } from '../session-catalog';
import type { RouteContext, RouteHandler, RequestScope } from '../request-context';

export function matchImage(
  {
    payload,
    method,
    requestGeneration,
    requestPathname,
    requestSignal,
  }: Pick<
    RouteContext,
    'payload' | 'method' | 'requestGeneration' | 'requestPathname' | 'requestSignal'
  >,
  callbacks: Pick<RestProxyCallbacks, 'postApiResponse'>,
  catalog: Pick<SessionCatalog, 'getCurrentWorkspaceResolutionRoot' | 'requireOpenWorkspaceRoot'>,
  authorize: SessionCatalog['authorizeSessionDirectory'],
  localImages: LocalImages,
  remoteImages: RemoteImages
): RouteHandler | undefined {
  if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.localImage)
    return async () => {
      const body = asRecord(payload.body);
      const source = body?.path;
      const path = typeof source === 'string' ? parseLocalImagePath(source) : null;
      if (!path) throw new Error('Invalid local image path');
      const requestedDirectory = body?.directory;
      if (
        requestedDirectory !== undefined &&
        (typeof requestedDirectory !== 'string' ||
          !requestedDirectory.trim() ||
          requestedDirectory.length > 4096)
      )
        throw new Error('Invalid local image directory');
      const sessionID = body?.sessionID;
      if (sessionID !== undefined && !isSafePersistedSessionId(sessionID))
        throw new Error('Invalid local image session');
      const directory = requestedDirectory ?? catalog.getCurrentWorkspaceResolutionRoot();
      if (typeof directory !== 'string') throw new Error('No open workspace for local image');
      if (typeof sessionID === 'string') {
        if (!(await authorize(sessionID, directory)))
          throw new Error('Session workspace folder is not open');
      } else catalog.requireOpenWorkspaceRoot(directory);
      const data = await localImages.load(
        path,
        directory,
        requestSignal ?? new AbortController().signal,
        body?.original === true
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (method === 'POST' && requestPathname === VARRO_API_ENDPOINTS.remoteImage)
    return async () => {
      const mode = readExtensionConfigState().remoteImages;
      if (mode === 'off') {
        remoteImages.cancel();
        throw new Error('Remote image loading is disabled in Varro settings');
      }
      const body = asRecord(payload.body);
      const automatic = body?.automatic === true;
      if (automatic && mode !== 'on') throw new Error('Automatic remote image loading is disabled');
      const source = body?.url;
      if (typeof source !== 'string') throw new Error('Missing remote image URL');
      const data = await remoteImages.load(source, requestSignal ?? new AbortController().signal);
      const currentMode = readExtensionConfigState().remoteImages;
      if (currentMode === 'off' || (automatic && currentMode !== 'on'))
        throw new Error('Remote image loading was disabled');
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  return undefined;
}

export function matchPartContent(
  {
    payload,
    method,
    requestGeneration,
    requestPathname,
    directSessionID,
    requestSignal,
  }: RouteContext,
  callbacks: Pick<RestProxyCallbacks, 'postApiResponse' | 'restoreStreamingText' | 'server'>,
  catalog: Pick<SessionCatalog, 'isHiddenSession' | 'getCurrentWorkspacePath'>,
  scope: RequestScope,
  imageThumbnails: ImageThumbnails
): RouteHandler | undefined {
  const contentMatch = requestPathname.match(
    /^\/session\/([^/]+)\/message\/([^/]+)\/part\/([^/]+)$/
  );
  if (method === 'GET' && contentMatch)
    return async () => {
      if (catalog.isHiddenSession(directSessionID)) throw new Error('404 Session not found');
      const thumbnail =
        new URL(payload.path, 'http://localhost').searchParams.get('view') === 'thumbnail';
      const thumbnailKey = `${scope.directory.getStore() ?? catalog.getCurrentWorkspacePath()}:${requestPathname}`;
      const cachedThumbnail = thumbnail ? imageThumbnails.peek(thumbnailKey) : undefined;
      if (cachedThumbnail !== undefined) {
        callbacks.postApiResponse(requestGeneration, {
          id: payload.id,
          data: { url: cachedThumbnail },
        });
        return;
      }
      const messagePath = `/session/${contentMatch[1]}/message/${contentMatch[2]}`;
      const message = asRecord(
        await scope.request('GET', messagePath, undefined, {
          signal: requestSignal,
          maxResponseBytes: SESSION_MESSAGE_FALLBACK_MAX_BYTES,
        })
      );
      const partID = decodeURIComponent(contentMatch[3]!);
      const parts = Array.isArray(message?.parts)
        ? message.parts.map(asRecord).filter((part): part is Record<string, unknown> => !!part)
        : [];
      const info = asRecord(message?.info);
      const candidates = (info && callbacks.restoreStreamingText?.(info, parts)) || parts;
      const part =
        candidates.find((candidate) => candidate?.id === partID) ??
        candidates
          .flatMap((candidate) => {
            const attachments = asRecord(candidate?.state)?.attachments;
            return Array.isArray(attachments) ? attachments.map(asRecord) : [];
          })
          .find((candidate) => candidate?.id === partID);
      if (
        !part ||
        part.sessionID !== directSessionID ||
        part.messageID !== decodeURIComponent(contentMatch[2]!)
      ) {
        throw new Error('404 Message content not found');
      }
      const detail =
        part.type === 'tool' && typeof part.tool === 'string' && isStepFilesTool(part.tool)
          ? await loadStepFileDetails(
              part,
              // An attach-only server keeps its snapshots elsewhere, even if this host has a similar store.
              callbacks.server.isAttachOnly ? null : undefined
            )
          : part;
      const data = thumbnail
        ? {
            url:
              part.type === 'file' && typeof part.url === 'string'
                ? await imageThumbnails.get(thumbnailKey, part.url, requestSignal)
                : null,
          }
        : projectPartAttachments(
            projectPartFileLists(detail),
            scope.directory.getStore() ?? catalog.getCurrentWorkspacePath()
          );
      requestSignal?.throwIfAborted();
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  return undefined;
}
