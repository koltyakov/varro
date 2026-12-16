import { describe, expect, it, vi } from 'vitest';
import { waitFor } from './wait-for.test-support';

import {
  applySessionMcpsWithDependencies,
  SessionMcpOperations,
  syncSessionMcpsWithDependencies,
} from './session/session-mcp';

describe('session MCP helpers', () => {
  it('prepares editor access even with no configured servers or selections', async () => {
    const prepareEditor = vi.fn(async () => {});
    const configured = vi.fn(async () => {});
    await syncSessionMcpsWithDependencies(
      {
        getSelectedMcpsForSession: () => [],
        getMcpStatus: () => ({}),
        hasEditorBridge: () => true,
        loadMcps: configured,
        getAvailableMcpNames: () => [],
        connectMcp: configured,
        authenticateMcp: configured,
        disconnectMcp: configured,
        prepareEditor,
        logError: vi.fn(),
      },
      'current'
    );
    expect(prepareEditor).toHaveBeenCalledWith('current');
    expect(configured).not.toHaveBeenCalled();
  });
  it('connects and disconnects MCPs to match the session selection', async () => {
    const connectMcp = vi.fn(async () => {});
    const authenticateMcp = vi.fn(async () => {});
    const disconnectMcp = vi.fn(async () => {});
    const loadMcps = vi.fn(async () => {});

    await syncSessionMcpsWithDependencies(
      {
        getSelectedMcpsForSession: () => ['beta'],
        getMcpStatus: () => ({
          alpha: { status: 'connected' },
          beta: { status: 'disabled' },
        }),
        loadMcps,
        getAvailableMcpNames: () => ['alpha', 'beta'],
        connectMcp,
        authenticateMcp,
        disconnectMcp,
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(disconnectMcp).toHaveBeenCalledWith('alpha');
    expect(connectMcp).toHaveBeenCalledWith('beta');
    expect(authenticateMcp).not.toHaveBeenCalled();
    expect(loadMcps).toHaveBeenCalledTimes(1);
  });

  it('waits for disconnects to settle when another MCP operation fails', async () => {
    let finishDisconnect: (() => void) | undefined;
    const loadMcps = vi.fn(async () => {});
    const logError = vi.fn();

    const sync = syncSessionMcpsWithDependencies(
      {
        getSelectedMcpsForSession: () => ['beta'],
        getMcpStatus: () => ({
          alpha: { status: 'connected' },
          beta: { status: 'disabled' },
        }),
        loadMcps,
        getAvailableMcpNames: () => ['alpha', 'beta'],
        connectMcp: async () => {
          throw new Error('connect failed');
        },
        authenticateMcp: vi.fn(async () => {}),
        disconnectMcp: () =>
          new Promise<void>((resolve) => {
            finishDisconnect = resolve;
          }),
        logError,
      },
      'session-1'
    );

    await waitFor(() => expect(finishDisconnect).toBeTypeOf('function'));
    expect(loadMcps).not.toHaveBeenCalled();

    finishDisconnect?.();
    await sync;

    expect(loadMcps).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledWith('syncSessionMcps', new Error('connect failed'));
  });

  it('preserves selected MCPs that require OAuth without authenticating implicitly', async () => {
    const connectMcp = vi.fn(async () => {});
    const authenticateMcp = vi.fn(async () => {});

    await syncSessionMcpsWithDependencies(
      {
        getSelectedMcpsForSession: () => ['oauth-server'],
        getMcpStatus: () => ({ 'oauth-server': { status: 'needs_auth' } }),
        loadMcps: vi.fn(async () => {}),
        getAvailableMcpNames: () => ['oauth-server'],
        connectMcp,
        authenticateMcp,
        disconnectMcp: vi.fn(async () => {}),
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(authenticateMcp).not.toHaveBeenCalled();
    expect(connectMcp).not.toHaveBeenCalled();
  });

  it('does not reconnect MCPs that require a configured client ID', async () => {
    const connectMcp = vi.fn(async () => {});
    const authenticateMcp = vi.fn(async () => {});

    await syncSessionMcpsWithDependencies(
      {
        getSelectedMcpsForSession: () => ['registered-server'],
        getMcpStatus: () => ({
          'registered-server': {
            status: 'needs_client_registration',
            error: 'Please provide clientId in config.',
          },
        }),
        loadMcps: vi.fn(async () => {}),
        getAvailableMcpNames: () => ['registered-server'],
        connectMcp,
        authenticateMcp,
        disconnectMcp: vi.fn(async () => {}),
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(connectMcp).not.toHaveBeenCalled();
    expect(authenticateMcp).not.toHaveBeenCalled();
  });

  it('keeps MCPs required by a running background session connected', async () => {
    const connectMcp = vi.fn(async () => {});
    const disconnectMcp = vi.fn(async () => {});

    await syncSessionMcpsWithDependencies(
      {
        getSelectedMcpsForSession: (sessionId) =>
          sessionId === 'session-a' ? ['alpha'] : ['beta'],
        getRequiredMcpSessionIds: () => ['session-a', 'session-b'],
        getMcpStatus: () => ({
          alpha: { status: 'connected' },
          beta: { status: 'disabled' },
        }),
        loadMcps: vi.fn(async () => {}),
        getAvailableMcpNames: () => ['alpha', 'beta'],
        connectMcp,
        authenticateMcp: vi.fn(async () => {}),
        disconnectMcp,
        logError: vi.fn(),
      },
      'session-b'
    );

    expect(connectMcp).toHaveBeenCalledWith('beta');
    expect(disconnectMcp).not.toHaveBeenCalledWith('alpha');
  });

  it('loads MCP status first when none has been hydrated yet', async () => {
    const loadMcps = vi.fn(async () => {});
    const getMcpStatus = vi
      .fn<() => Record<string, { status: 'connected' | 'disabled' }>>()
      .mockReturnValueOnce({})
      .mockReturnValueOnce({ alpha: { status: 'connected' } })
      .mockReturnValueOnce({ alpha: { status: 'connected' } });

    await syncSessionMcpsWithDependencies(
      {
        getSelectedMcpsForSession: () => ['alpha'],
        getMcpStatus,
        loadMcps,
        getAvailableMcpNames: () => ['alpha'],
        connectMcp: vi.fn(async () => {}),
        authenticateMcp: vi.fn(async () => {}),
        disconnectMcp: vi.fn(async () => {}),
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(loadMcps).toHaveBeenCalledTimes(1);
  });

  it('hydrates an uninitialized session MCP selection before syncing', async () => {
    const loadMcps = vi.fn(async () => {
      selected = ['alpha'];
    });
    const connectMcp = vi.fn(async () => {});
    const disconnectMcp = vi.fn(async () => {});
    let selected: string[] | null = null;

    await syncSessionMcpsWithDependencies(
      {
        getSelectedMcpsForSession: () => selected,
        getMcpStatus: () => ({ alpha: { status: 'connected' } }),
        loadMcps,
        getAvailableMcpNames: () => ['alpha'],
        connectMcp,
        authenticateMcp: vi.fn(async () => {}),
        disconnectMcp,
        logError: vi.fn(),
      },
      'session-1'
    );

    expect(loadMcps).toHaveBeenCalledTimes(1);
    expect(connectMcp).not.toHaveBeenCalled();
    expect(disconnectMcp).not.toHaveBeenCalled();
  });

  it('stores the selected MCPs before syncing them', async () => {
    const setSelectedMcpsForSession = vi.fn();
    const syncSessionMcps = vi.fn(async () => {});

    await applySessionMcpsWithDependencies(
      {
        setSelectedMcpsForSession,
        setDraftSelectedMcps: vi.fn(),
        syncSessionMcps,
      },
      ['beta'],
      'session-1'
    );

    expect(setSelectedMcpsForSession).toHaveBeenCalledWith('session-1', ['beta']);
    expect(syncSessionMcps).toHaveBeenCalledWith('session-1');
  });

  it('serializes rapid reconciliations so the latest selection wins', async () => {
    let resolveFirstConnect: (() => void) | undefined;
    const statuses = new Map<string, { status: 'connected' | 'disabled' }>([
      ['alpha', { status: 'connected' }],
      ['beta', { status: 'disabled' }],
    ]);
    const selections = new Map([
      ['session-a', ['beta']],
      ['session-b', ['alpha']],
    ]);
    const connectMcp = vi.fn(async (name: string) => {
      if (name === 'beta') {
        await new Promise<void>((resolve) => {
          resolveFirstConnect = resolve;
        });
      }
      statuses.set(name, { status: 'connected' });
    });
    const disconnectMcp = vi.fn(async (name: string) => {
      statuses.set(name, { status: 'disabled' });
    });
    const operations = new SessionMcpOperations({
      getSelectedMcpsForSession: (sessionId) =>
        sessionId ? (selections.get(sessionId) ?? []) : [],
      getRequiredMcpSessionIds: (sessionId) => (sessionId ? [sessionId] : []),
      getMcpStatus: () => Object.fromEntries(statuses),
      loadMcps: vi.fn(async () => {}),
      getAvailableMcpNames: () => ['alpha', 'beta'],
      connectMcp,
      authenticateMcp: vi.fn(async () => {}),
      disconnectMcp,
      logError: vi.fn(),
      setSelectedMcpsForSession: vi.fn(),
      setDraftSelectedMcps: vi.fn(),
    });

    const first = operations.syncSessionMcps('session-a');
    await waitFor(() => expect(connectMcp).toHaveBeenCalledWith('beta'));
    const second = operations.syncSessionMcps('session-b');

    expect(connectMcp).not.toHaveBeenCalledWith('alpha');
    resolveFirstConnect?.();
    await Promise.all([first, second]);

    expect(connectMcp.mock.calls.map(([name]) => name)).toEqual(['beta', 'alpha']);
    expect(disconnectMcp.mock.calls.map(([name]) => name)).toEqual(['alpha', 'beta']);
    expect(Object.fromEntries(statuses)).toEqual({
      alpha: { status: 'connected' },
      beta: { status: 'disabled' },
    });
  });

  it('refreshes status after superseded side effects before reconciling the latest selection', async () => {
    let resolveFirstConnect: (() => void) | undefined;
    const cachedStatuses = new Map<string, { status: 'connected' | 'disabled' }>([
      ['alpha', { status: 'connected' }],
      ['beta', { status: 'disabled' }],
    ]);
    const remoteStatuses = new Map(cachedStatuses);
    const selections = new Map([
      ['session-a', ['beta']],
      ['session-b', ['alpha']],
    ]);
    const connectMcp = vi.fn(async (name: string) => {
      if (name === 'beta') {
        await new Promise<void>((resolve) => {
          resolveFirstConnect = resolve;
        });
      }
      remoteStatuses.set(name, { status: 'connected' });
    });
    const disconnectMcp = vi.fn(async (name: string) => {
      remoteStatuses.set(name, { status: 'disabled' });
    });
    const loadMcps = vi.fn(async () => {
      cachedStatuses.clear();
      for (const [name, status] of remoteStatuses) cachedStatuses.set(name, status);
    });
    const operations = new SessionMcpOperations({
      getSelectedMcpsForSession: (sessionId) =>
        sessionId ? (selections.get(sessionId) ?? []) : [],
      getRequiredMcpSessionIds: (sessionId) => (sessionId ? [sessionId] : []),
      getMcpStatus: () => Object.fromEntries(cachedStatuses),
      loadMcps,
      getAvailableMcpNames: () => ['alpha', 'beta'],
      connectMcp,
      authenticateMcp: vi.fn(async () => {}),
      disconnectMcp,
      logError: vi.fn(),
      setSelectedMcpsForSession: vi.fn(),
      setDraftSelectedMcps: vi.fn(),
    });

    const first = operations.syncSessionMcps('session-a');
    await waitFor(() => expect(connectMcp).toHaveBeenCalledWith('beta'));
    const second = operations.syncSessionMcps('session-b');
    resolveFirstConnect?.();
    await Promise.all([first, second]);

    expect(loadMcps).toHaveBeenCalledWith({ fresh: true });
    expect(connectMcp.mock.calls.map(([name]) => name)).toEqual(['beta', 'alpha']);
    expect(disconnectMcp.mock.calls.map(([name]) => name)).toEqual(['alpha', 'beta']);
    expect(Object.fromEntries(remoteStatuses)).toEqual({
      alpha: { status: 'connected' },
      beta: { status: 'disabled' },
    });
  });

  it('retries a failed authoritative refresh before the queued reconciliation', async () => {
    let resolveFirstConnect: (() => void) | undefined;
    let freshLoadCount = 0;
    const cachedStatuses = new Map<string, { status: 'connected' | 'disabled' }>([
      ['alpha', { status: 'connected' }],
      ['beta', { status: 'disabled' }],
    ]);
    const remoteStatuses = new Map(cachedStatuses);
    const selections = new Map([
      ['session-a', ['beta']],
      ['session-b', ['alpha']],
    ]);
    const loadMcps = vi.fn(async (options?: { fresh?: boolean }) => {
      if (options?.fresh && ++freshLoadCount === 1) return false;
      cachedStatuses.clear();
      for (const [name, status] of remoteStatuses) cachedStatuses.set(name, status);
      return true;
    });
    const operations = new SessionMcpOperations({
      getSelectedMcpsForSession: (sessionId) =>
        sessionId ? (selections.get(sessionId) ?? []) : [],
      getRequiredMcpSessionIds: (sessionId) => (sessionId ? [sessionId] : []),
      getMcpStatus: () => Object.fromEntries(cachedStatuses),
      loadMcps,
      getAvailableMcpNames: () => ['alpha', 'beta'],
      connectMcp: vi.fn(async (name: string) => {
        if (name === 'beta') {
          await new Promise<void>((resolve) => {
            resolveFirstConnect = resolve;
          });
        }
        remoteStatuses.set(name, { status: 'connected' });
      }),
      authenticateMcp: vi.fn(async () => {}),
      disconnectMcp: vi.fn(async (name: string) => {
        remoteStatuses.set(name, { status: 'disabled' });
      }),
      logError: vi.fn(),
      setSelectedMcpsForSession: vi.fn(),
      setDraftSelectedMcps: vi.fn(),
    });

    const first = operations.syncSessionMcps('session-a');
    await waitFor(() => expect(resolveFirstConnect).toBeTypeOf('function'));
    const second = operations.syncSessionMcps('session-b');
    resolveFirstConnect?.();
    await Promise.all([first, second]);

    expect(loadMcps.mock.calls.filter(([options]) => options?.fresh)).toHaveLength(3);
    expect(Object.fromEntries(remoteStatuses)).toEqual({
      alpha: { status: 'connected' },
      beta: { status: 'disabled' },
    });
  });

  it('stores and immediately reconciles MCP selections for a draft', async () => {
    const setDraftSelectedMcps = vi.fn();
    const syncSessionMcps = vi.fn(async () => {});

    await applySessionMcpsWithDependencies(
      {
        setSelectedMcpsForSession: vi.fn(),
        setDraftSelectedMcps,
        syncSessionMcps,
      },
      ['browser-bridge'],
      null
    );

    expect(setDraftSelectedMcps).toHaveBeenCalledWith(['browser-bridge']);
    expect(syncSessionMcps).toHaveBeenCalledWith(null);
  });

  it('preserves background connections even when explicitly removed from a draft', async () => {
    const disconnectMcp = vi.fn(async () => {});
    let draftSelection = ['browser-bridge'];
    const operations = new SessionMcpOperations({
      getSelectedMcpsForSession: (sessionId) =>
        sessionId === null ? draftSelection : sessionId === 'background' ? ['browser-bridge'] : [],
      getRequiredMcpSessionIds: () => ['background'],
      getMcpStatus: () => ({ 'browser-bridge': { status: 'connected' } }),
      loadMcps: vi.fn(async () => {}),
      getAvailableMcpNames: () => ['browser-bridge'],
      connectMcp: vi.fn(async () => {}),
      authenticateMcp: vi.fn(async () => {}),
      disconnectMcp,
      logError: vi.fn(),
      setSelectedMcpsForSession: vi.fn(),
      setDraftSelectedMcps: (names) => {
        draftSelection = names;
      },
    });

    await operations.applySessionMcps([], null);

    expect(disconnectMcp).not.toHaveBeenCalled();
  });

  it('disconnects an MCP removed from a draft unless a background session requires it', async () => {
    const disconnectMcp = vi.fn(async () => {});

    await syncSessionMcpsWithDependencies(
      {
        getSelectedMcpsForSession: (sessionId) =>
          sessionId === null ? [] : sessionId === 'background' ? ['docs'] : [],
        getRequiredMcpSessionIds: () => ['background'],
        getMcpStatus: () => ({
          'browser-bridge': { status: 'connected' },
          docs: { status: 'connected' },
        }),
        loadMcps: vi.fn(async () => {}),
        getAvailableMcpNames: () => ['browser-bridge', 'docs'],
        connectMcp: vi.fn(async () => {}),
        authenticateMcp: vi.fn(async () => {}),
        disconnectMcp,
        logError: vi.fn(),
      },
      null
    );

    expect(disconnectMcp).toHaveBeenCalledWith('browser-bridge');
    expect(disconnectMcp).not.toHaveBeenCalledWith('docs');
  });
});
