/* oxlint-disable anti-slop/no-unknown-parameters -- The fake OpenCode server forwards request bodies unchanged. */
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  callbackPart,
  createProxy,
  expectApiResponse,
  makePayload,
  workspaceContext,
} from '../rest-proxy.test-support';
import { OpenCodeTransport, type OpenCodeRequestOptions } from '../open-code-transport';
import type { RestProxyCallbacks } from './types';

// The managed server sends OpenCode physical directories while VS Code keeps the
// symlinked spelling. The local database read must use and report the same spellings.
describe.skipIf(process.platform === 'win32')(
  'session history scope through a symlinked workspace',
  () => {
    let temp: string;
    let physical: string;
    let logical: string;
    let database: string;

    beforeEach(async () => {
      temp = await realpath(await mkdtemp(join(tmpdir(), 'varro-scope-alias-')));
      physical = join(temp, 'data', 'Project');
      logical = join(temp, 'home', 'Project');
      await mkdir(join(physical, 'sub'), { recursive: true });
      await mkdir(join(temp, 'home'));
      await symlink(physical, logical, 'dir');
      // Never fall back to the user's OpenCode database.
      database = join(temp, 'opencode.db');
      vi.stubEnv('OPENCODE_DB', database);
      const db = new DatabaseSync(database);
      try {
        db.exec(
          'CREATE TABLE session_v2(id TEXT, directory TEXT, project_id TEXT, parent_id TEXT, metadata TEXT)'
        );
        db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL, NULL)').run(
          'ses_root',
          physical,
          'global'
        );
        db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, NULL, NULL)').run(
          'ses_nested',
          join(physical, 'sub'),
          'global'
        );
      } finally {
        db.close();
      }
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(temp, { recursive: true, force: true });
    });

    function rawSession(id: string, directory: string, updated: number) {
      return {
        id,
        title: id,
        projectID: 'global',
        location: { directory },
        time: { created: updated, updated },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      };
    }

    async function connect() {
      const sessionQueries: Array<string | null> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) => {
          const url = new URL(String(input));
          if (url.pathname === '/global/health' || url.pathname === '/api/info')
            return Response.json({ healthy: true, version: '2.6.3' });
          if (url.pathname === '/api/location')
            return Response.json({
              directory: physical,
              project: { id: 'global', directory: '/', vcs: 'none' },
            });
          if (url.pathname === '/api/session') {
            const directory = url.searchParams.get('directory');
            sessionQueries.push(directory);
            // The exact-directory page also carries a root row, so the raw-data
            // filter must still exclude the current folder.
            return Response.json({
              data:
                directory === join(physical, 'sub')
                  ? [rawSession('ses_nested', directory, 2), rawSession('ses_root', physical, 1)]
                  : [],
            });
          }
          throw new Error(`Unexpected OpenCode request: ${url.pathname}`);
        })
      );
      const transport = new OpenCodeTransport({
        sessionStateDirectory: join(temp, 'state'),
        getUrl: () => 'http://localhost:4096',
        getWorkspaceCwd: () => logical,
        getStatus: () => ({
          state: 'running',
          url: 'http://localhost:4096',
          eventStream: 'healthy',
        }),
        isDisposing: () => false,
        updateEventStreamState: vi.fn(),
        emitEvent: vi.fn(),
      });
      expect(await transport.checkHealth()).toBe(true);
      expect(transport.version).toBe(2);

      const filtered: Array<[string, string]> = [];
      const server: RestProxyCallbacks['server'] = {
        apiVersion: transport.version,
        isAttachOnly: false,
        sessionListRevision: undefined,
        getWorkspaceCwd: () => logical,
        editorDirectory: (directory: string) => transport.editorDirectory(directory),
        workspaceDirectory: (directory: string) => transport.workspaceDirectory(directory),
        savedDirectories: (directory: string) => transport.savedDirectories(directory),
        learnLoadedDirectories: (signal) => transport.learnLoadedDirectories(signal),
        request: (
          method: string,
          path: string,
          body?: unknown,
          options?: OpenCodeRequestOptions
        ) => {
          const filter = options?.sessionDirectoryFilter;
          return transport.request(
            method,
            path,
            body,
            filter
              ? {
                  ...options,
                  sessionDirectoryFilter: (directory, projectID) => {
                    filtered.push([directory, projectID]);
                    return filter(directory, projectID);
                  },
                }
              : options
          );
        },
      };
      const { proxy, callbacks } = createProxy({
        server,
        getSessionHistoryScope: () => 'descendants',
        contextProvider: callbackPart('contextProvider', {
          context: workspaceContext({
            workspacePath: logical,
            workspaceFolders: [{ name: 'Project', path: logical }],
          }),
        }),
      });
      return { proxy, callbacks, sessionQueries, filtered };
    }

    it('reports nested sessions stored under the physical directory', async () => {
      const { proxy, callbacks } = await connect();
      const query = new URLSearchParams({ directory: logical, options: 'true' });

      await proxy.handleRequest(makePayload(1, 'GET', `/varro/session-history-scope?${query}`));

      expectApiResponse(callbacks, { id: 1, data: { nested: true, worktree: false } });
    });

    it('searches * in the nested directory and filters raw rows by the workspace spelling', async () => {
      const { proxy, callbacks, sessionQueries, filtered } = await connect();
      const query = new URLSearchParams({ directory: logical, search: '*', roots: 'true' });

      await proxy.handleRequest(makePayload(2, 'GET', `/session?${query}&limit=30`));

      expectApiResponse(callbacks, {
        id: 2,
        data: {
          items: [expect.objectContaining({ id: 'ses_nested', directory: join(logical, 'sub') })],
          hasMore: false,
        },
      });
      // One exact-directory stream in OpenCode's spelling, not a global history scan.
      expect(new Set(sessionQueries)).toEqual(new Set([join(physical, 'sub')]));
      expect(filtered).toEqual(
        expect.arrayContaining([
          [join(logical, 'sub'), 'global'],
          [logical, 'global'],
        ])
      );
      expect(filtered.every(([directory]) => !directory.startsWith(physical))).toBe(true);
    });
  }
);
