import { VARRO_API_ENDPOINTS } from '../../shared/protocol';
import { MAX_PATH_LENGTH, MAX_QUERY_LENGTH } from './validation-utils';

const API_BASE = 'http://varro.local';

/**
 * Single source of truth for the webview -> OpenCode proxy security boundary.
 *
 * Each incoming `(method, path)` is matched against `API_ROUTES` top to bottom;
 * the first route whose path pattern matches decides the result (mirroring the
 * early-return semantics of the previous imperative cascade). A miss means the
 * request is rejected. Keep more specific patterns above the param/catch-all
 * patterns that could also match them (e.g. `/session/status` before
 * `/session/:id`, and `/session/:id/diff` before `/session/:id/:action`).
 */
export function isAllowedApiRequest(method: string, path: string) {
  const url = parseRelativeApiUrl(path);
  if (!url) return false;
  const segments = url.pathname.split('/').filter(Boolean);
  if (!segments.every(isSafePathSegment)) return false;

  for (const route of API_ROUTES) {
    const params = matchRouteSegments(route.segments, segments);
    if (params) return route.allow({ method, url, params });
  }
  return false;
}

interface RouteContext {
  method: string;
  url: URL;
  params: Record<string, string>;
}

interface ApiRoute {
  segments: string[];
  allow: (ctx: RouteContext) => boolean;
}

const SESSION_ACTIONS = new Set([
  'abort',
  'interrupt-child',
  'background-parent',
  'resume-steering',
  'fork',
  'prompt_async',
  'revert',
  'revert-commit',
  'summarize',
  'unrevert',
  'init',
  'command',
  'side-question',
]);

const noQuery = (url: URL) => !url.search;

const onlyQuery = (url: URL, ...keys: string[]) => {
  for (const key of url.searchParams.keys()) {
    if (!keys.includes(key)) return false;
  }
  return true;
};

const requiredQuery = (url: URL, key: string) => Boolean(url.searchParams.get(key)?.trim());
const MAX_SESSION_PAGE_LIMIT = 1_000_000;

const singleRequiredQuery = (url: URL, key: string) => {
  const values = url.searchParams.getAll(key);
  return values.length === 1 && Boolean(values[0]?.trim());
};

const positiveIntegerQuery = (url: URL, key: string) => {
  const values = url.searchParams.getAll(key);
  if (values.length !== 1 || !/^\d+$/.test(values[0]!)) return false;
  const value = Number(values[0]);
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_SESSION_PAGE_LIMIT;
};

const optionalDirectoryQuery = (url: URL) => {
  const directories = url.searchParams.getAll('directory');
  return (
    onlyQuery(url, 'directory') &&
    directories.length <= 1 &&
    (directories.length === 0 || requiredQuery(url, 'directory'))
  );
};

const queryWithOptionalDirectory = (url: URL, ...keys: string[]) => {
  const directories = url.searchParams.getAll('directory');
  return (
    onlyQuery(url, ...keys, 'directory') &&
    directories.length <= 1 &&
    (directories.length === 0 || requiredQuery(url, 'directory'))
  );
};

const filteredSessionQuery = (url: URL) =>
  positiveIntegerQuery(url, 'limit') &&
  url.searchParams.getAll('roots').length === 1 &&
  url.searchParams.get('roots') === 'true' &&
  ((queryWithOptionalDirectory(url, 'limit', 'search', 'roots') &&
    singleRequiredQuery(url, 'search')) ||
    (onlyQuery(url, 'limit', 'search', 'roots', 'directory', 'continuation') &&
      singleRequiredQuery(url, 'directory') &&
      singleRequiredQuery(url, 'search') &&
      url.searchParams.get('search') === '*' &&
      positiveIntegerQuery(url, 'continuation')) ||
    (queryWithOptionalDirectory(url, 'limit', 'archivedOnly', 'roots') &&
      url.searchParams.getAll('archivedOnly').length === 1 &&
      url.searchParams.get('archivedOnly') === 'true'));

const methodsNoQuery =
  (...methods: string[]) =>
  ({ method, url }: RouteContext) =>
    methods.includes(method) && noQuery(url);

const route = (pattern: string, allow: (ctx: RouteContext) => boolean): ApiRoute => ({
  segments: pattern.split('/').filter(Boolean),
  allow,
});

/**
 * Match a request's path segments against a route pattern. Pattern segments
 * prefixed with `:` capture any single (already validated) segment by name;
 * all other segments must match literally. Returns the captured params on a
 * match, or `null` when the shapes differ.
 */
function matchRouteSegments(pattern: string[], segments: string[]): Record<string, string> | null {
  if (pattern.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i += 1) {
    const patternSegment = pattern[i]!;
    if (patternSegment.startsWith(':')) {
      params[patternSegment.slice(1)] = segments[i]!;
      continue;
    }
    if (patternSegment !== segments[i]) return null;
  }
  return params;
}

const API_ROUTES: ApiRoute[] = [
  route('/global/health', methodsNoQuery('GET')),
  route('/global/config', methodsNoQuery('GET')),
  route('/model/default', methodsNoQuery('GET')),
  route('/config/providers', methodsNoQuery('GET')),
  route(VARRO_API_ENDPOINTS.startupDiagnostics, methodsNoQuery('GET')),
  route('/provider', methodsNoQuery('GET')),
  route('/provider/auth', methodsNoQuery('GET')),
  route('/auth/:id', methodsNoQuery('PUT', 'DELETE')),
  route('/command', methodsNoQuery('GET')),
  route('/skill', methodsNoQuery('GET')),
  route('/mcp', methodsNoQuery('GET')),
  route(VARRO_API_ENDPOINTS.mcpDefaults, methodsNoQuery('GET', 'POST')),
  route(VARRO_API_ENDPOINTS.mcpConfig, methodsNoQuery('POST', 'DELETE')),
  route(VARRO_API_ENDPOINTS.mcpConfigOpen, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.skill, methodsNoQuery('DELETE')),
  route('/lsp', methodsNoQuery('GET')),
  route('/vcs/status', methodsNoQuery('GET')),
  route('/agent', methodsNoQuery('GET')),
  route('/question', methodsNoQuery('GET')),
  route('/permission', methodsNoQuery('GET')),
  route('/permission/:id/reply', methodsNoQuery('POST')),
  route(
    '/session',
    ({ method, url }) =>
      (method === 'GET' &&
        (noQuery(url) ||
          (queryWithOptionalDirectory(url, 'limit') && positiveIntegerQuery(url, 'limit')) ||
          filteredSessionQuery(url))) ||
      (method === 'POST' && optionalDirectoryQuery(url))
  ),
  route('/session/status', methodsNoQuery('GET')),
  route('/experimental/workspace/status', methodsNoQuery('GET')),
  route(
    VARRO_API_ENDPOINTS.modelPricing,
    ({ method, url }) =>
      method === 'GET' &&
      onlyQuery(url, 'providerID', 'modelID') &&
      requiredQuery(url, 'providerID') &&
      requiredQuery(url, 'modelID')
  ),
  route(
    VARRO_API_ENDPOINTS.providerLimit,
    ({ method, url }) =>
      method === 'GET' &&
      onlyQuery(url, 'providerID', 'modelID') &&
      requiredQuery(url, 'providerID')
  ),
  route(
    VARRO_API_ENDPOINTS.workspaceFile,
    ({ method, url }) => method === 'GET' && onlyQuery(url, 'path') && requiredQuery(url, 'path')
  ),
  route(
    VARRO_API_ENDPOINTS.workspacePathResolve,
    ({ method, url }) => method === 'GET' && onlyQuery(url, 'path') && requiredQuery(url, 'path')
  ),
  route(VARRO_API_ENDPOINTS.workspaceFilePick, methodsNoQuery('GET')),
  route(VARRO_API_ENDPOINTS.copiedSelectionMatch, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.remoteImage, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.localImage, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.citationPaths, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.citationSymbols, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.workspaceProblems, methodsNoQuery('GET')),
  route(
    VARRO_API_ENDPOINTS.sessionTransferHide,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    VARRO_API_ENDPOINTS.sessionHistoryScope,
    ({ method, url }) =>
      (method === 'GET' || method === 'POST') &&
      singleRequiredQuery(url, 'directory') &&
      (onlyQuery(url, 'directory') ||
        (method === 'GET' &&
          onlyQuery(url, 'directory', 'options', 'older') &&
          (!url.searchParams.has('older') ||
            (singleRequiredQuery(url, 'older') && url.searchParams.get('older') === 'true')) &&
          url.searchParams.getAll('options').length === 1 &&
          url.searchParams.get('options') === 'true'))
  ),
  route(VARRO_API_ENDPOINTS.sessionHistoryFolderOnly, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.openCodeConfig, methodsNoQuery('GET')),
  route(VARRO_API_ENDPOINTS.openCodeConfigModelRouting, methodsNoQuery('POST')),
  route(
    VARRO_API_ENDPOINTS.promptCompletion,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    VARRO_API_ENDPOINTS.dictationPolish,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    VARRO_API_ENDPOINTS.shellTitle,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(VARRO_API_ENDPOINTS.promptCompletionModels, methodsNoQuery('GET')),
  route(VARRO_API_ENDPOINTS.promptCompletionTest, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.openCodeConfigDisableProvider, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.openCodeConfigPermissions, methodsNoQuery('GET', 'POST')),
  route(VARRO_API_ENDPOINTS.openCodeGlobalPermissions, methodsNoQuery('GET', 'POST')),
  route(VARRO_API_ENDPOINTS.permissionJudge, methodsNoQuery('POST')),
  route(VARRO_API_ENDPOINTS.decisionProviders, methodsNoQuery('GET', 'POST')),
  route(
    VARRO_API_ENDPOINTS.permissionProjectAllow,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    VARRO_API_ENDPOINTS.permissionSessionAllow,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    VARRO_API_ENDPOINTS.permissionGlobalAllow,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(VARRO_API_ENDPOINTS.permissionSessionRules, ({ method, url }) =>
    method === 'GET'
      ? onlyQuery(url, 'sessionId', 'directory') && requiredQuery(url, 'sessionId')
      : method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(VARRO_API_ENDPOINTS.permissionServerMemory, ({ method, url }) =>
    method === 'GET'
      ? onlyQuery(url, 'sessionId', 'directory')
      : (method === 'DELETE' || method === 'PATCH') && optionalDirectoryQuery(url)
  ),
  route(
    VARRO_API_ENDPOINTS.permissionJudgeModel,
    ({ method, url }) => method === 'GET' && onlyQuery(url, 'providerID', 'modelID', 'variant')
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/diff-summary`,
    ({ method, url }) => method === 'GET' && queryWithOptionalDirectory(url, 'revision')
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/followup-usage`,
    ({ method, url }) => method === 'GET' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/step-files`,
    ({ method, url }) => method === 'GET' && optionalDirectoryQuery(url)
  ),
  route(`${VARRO_API_ENDPOINTS.session}/:id/activate`, methodsNoQuery('POST')),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/reference`,
    ({ method, url }) => (method === 'GET' || method === 'POST') && noQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/location`,
    ({ method, url }) => method === 'GET' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/worktree`,
    ({ method, url }) => method === 'DELETE' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/terminal`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/files`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/changes`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/followups`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/followups/dismiss`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/followups/session`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/pin`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/todo`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/retry`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/reorder-pin`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/permission-mode`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/rename-if-untitled`,
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    `${VARRO_API_ENDPOINTS.session}/:id/delete`,
    ({ method, url }) => method === 'DELETE' && optionalDirectoryQuery(url)
  ),
  route(VARRO_API_ENDPOINTS.sessionTrash, methodsNoQuery('GET', 'DELETE')),
  route(VARRO_API_ENDPOINTS.planOpen, methodsNoQuery('POST')),
  route(
    `${VARRO_API_ENDPOINTS.sessionTrash}/:id/:action`,
    ({ method, url, params }) =>
      noQuery(url) &&
      ((method === 'POST' && params.action === 'restore') ||
        (method === 'DELETE' && params.action === 'delete'))
  ),
  route(
    '/question/:id/:action',
    ({ method, url, params }) =>
      method === 'POST' && noQuery(url) && (params.action === 'reply' || params.action === 'reject')
  ),
  route('/mcp/:id/auth/authenticate', methodsNoQuery('POST')),
  route('/mcp/:id/auth', methodsNoQuery('POST', 'DELETE')),
  route('/mcp/:id/auth/callback', methodsNoQuery('POST')),
  route(
    '/mcp/:id/:action',
    ({ method, url, params }) =>
      method === 'POST' &&
      noQuery(url) &&
      (params.action === 'connect' || params.action === 'disconnect')
  ),
  route(
    '/provider/:id/oauth/:action',
    ({ method, url, params }) =>
      method === 'POST' &&
      noQuery(url) &&
      (params.action === 'authorize' || params.action === 'callback')
  ),
  route('/experimental/workspace/warp', methodsNoQuery('POST')),
  route(
    '/session/:id/diff',
    ({ method, url }) => method === 'GET' && queryWithOptionalDirectory(url, 'messageID')
  ),
  route(
    '/session/:id/message',
    ({ method, url }) =>
      method === 'GET' &&
      queryWithOptionalDirectory(url, 'limit', 'before') &&
      (!url.searchParams.has('before') || requiredQuery(url, 'limit'))
  ),
  route(
    '/session/:id/message/:messageId/part/:partId',
    ({ method, url }) =>
      method === 'GET' &&
      queryWithOptionalDirectory(url, 'view') &&
      (!url.searchParams.has('view') || url.searchParams.get('view') === 'thumbnail')
  ),
  route(
    '/session/:id/message/:messageId',
    ({ method, url }) => method === 'DELETE' && optionalDirectoryQuery(url)
  ),
  route('/session/:id/todo', ({ method, url }) => method === 'GET' && optionalDirectoryQuery(url)),
  route('/session/:id/goal', ({ method, url }) => method === 'GET' && optionalDirectoryQuery(url)),
  route(
    '/session/:id/editor-mcp',
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    '/session/:id/context-usage',
    ({ method, url }) => method === 'GET' && optionalDirectoryQuery(url)
  ),
  route(
    '/session/:id/context-inspector',
    ({ method, url }) => method === 'POST' && optionalDirectoryQuery(url)
  ),
  route(
    '/session/:id/child-task-controls',
    ({ method, url }) => method === 'GET' && optionalDirectoryQuery(url)
  ),
  route(
    '/session/:id/background-process',
    ({ method, url }) => method === 'GET' && optionalDirectoryQuery(url)
  ),
  route(
    '/session/:id/background-process/:processId',
    ({ method, url }) => (method === 'PATCH' || method === 'DELETE') && optionalDirectoryQuery(url)
  ),
  route('/session/:id/background-process/:processId/output', ({ method, url }) => {
    const cursors = url.searchParams.getAll('cursor');
    return (
      method === 'GET' &&
      queryWithOptionalDirectory(url, 'cursor') &&
      cursors.length <= 1 &&
      (cursors.length === 0 ||
        (/^\d+$/.test(cursors[0]!) && Number.isSafeInteger(Number(cursors[0]))))
    );
  }),
  route(
    '/session/:id/share',
    ({ method, url }) => (method === 'POST' || method === 'DELETE') && optionalDirectoryQuery(url)
  ),
  route(
    '/session/:id/:action',
    ({ method, url, params }) =>
      method === 'POST' && SESSION_ACTIONS.has(params.action!) && optionalDirectoryQuery(url)
  ),
  route(
    '/session/:id',
    ({ method, url }) =>
      (method === 'GET' || method === 'PATCH' || method === 'DELETE') && optionalDirectoryQuery(url)
  ),
];

function parseRelativeApiUrl(path: string): URL | null {
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  try {
    const url = new URL(path, API_BASE);
    if (url.origin !== API_BASE) return null;
    if (url.pathname.length > MAX_PATH_LENGTH || url.search.length > MAX_QUERY_LENGTH) return null;
    return url;
  } catch {
    return null;
  }
}

function isSafePathSegment(segment: string) {
  if (!segment || segment === '.' || segment === '..') return false;
  if (segment.length > 512) return false;
  return !/%2f|%5c/i.test(segment);
}
