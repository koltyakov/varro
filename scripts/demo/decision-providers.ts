import type { DecisionProviderStatus } from '../../src/shared/protocol';
import { DecisionProviders as HostDecisionProviders } from '../../src/extension/decision-providers';

// Display the reference profile's Jev status without installing a credential.
export class DecisionProviders extends HostDecisionProviders {
  override async status(): Promise<DecisionProviderStatus> {
    return {
      jev: { connected: true, model: 'jev-latest', credentialSource: 'secret', autoApprove: true },
    };
  }
}
