import { VARRO_API_ENDPOINTS } from '../../../shared/protocol';
import type { ModelPricingCatalog } from '../../model-pricing';
import { StartupDiagnostics } from '../../startup-diagnostics';
import type { RestProxyCallbacks } from '../types';
import type { SessionCatalog } from '../session-catalog';
import { parseProviderLimitRequest, parseRenameIfUntitledRequest } from '../request-parsers';
import type { RouteContext, RouteHandler } from '../request-context';

export function matchProviders(
  { payload, method, requestGeneration, explicitWorkspaceDirectory, requestSignal }: RouteContext,
  callbacks: Pick<
    RestProxyCallbacks,
    | 'sessionTitleFallback'
    | 'postApiResponse'
    | 'server'
    | 'providerLimitService'
    | 'simulateNoProviders'
  >,
  catalog: Pick<SessionCatalog, 'getCurrentWorkspaceResolutionRoot'>,
  modelPricing: ModelPricingCatalog
): RouteHandler | undefined {
  const renameSessionID = parseRenameIfUntitledRequest(method, payload.path);
  if (renameSessionID)
    return async () => {
      const data = await callbacks.sessionTitleFallback.renameIfUntitled(
        renameSessionID,
        explicitWorkspaceDirectory ?? catalog.getCurrentWorkspaceResolutionRoot()
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const pricingUrl = new URL(payload.path, 'http://localhost');
  if (method === 'GET' && pricingUrl.pathname === VARRO_API_ENDPOINTS.startupDiagnostics)
    return async () => {
      const data = await new StartupDiagnostics(callbacks.server).read(
        explicitWorkspaceDirectory ?? catalog.getCurrentWorkspaceResolutionRoot() ?? undefined,
        requestSignal
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };
  if (method === 'GET' && pricingUrl.pathname === VARRO_API_ENDPOINTS.modelPricing)
    return async () => {
      const data = await modelPricing.get(
        pricingUrl.searchParams.get('providerID') ?? '',
        pricingUrl.searchParams.get('modelID') ?? ''
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const providerLimitRequest = parseProviderLimitRequest(method, payload.path);
  if (providerLimitRequest)
    return async () => {
      const data = await callbacks.providerLimitService.get(
        providerLimitRequest.providerID,
        providerLimitRequest.modelID,
        explicitWorkspaceDirectory ?? catalog.getCurrentWorkspaceResolutionRoot()
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  if (callbacks.simulateNoProviders && method === 'GET' && payload.path === '/config/providers')
    return () => {
      callbacks.postApiResponse(requestGeneration, {
        id: payload.id,
        data: { providers: [], default: {} },
      });
    };

  return undefined;
}
