import type { ExtensionContext } from 'vscode';
import { activate as activateVarro, deactivate } from '../../src/extension/extension';
import { HostPersistence } from '../../src/extension/host-persistence';
import { ModelPreferencesStore } from '../../src/extension/model-preferences-store';
import { parseModelPreferences } from '../../src/shared/model-preferences';
import edition from './edition.json' with { type: 'json' };

export { deactivate };

export async function activate(context: ExtensionContext) {
  if (!process.env.VARRO_TEST_STATE_ROOT || !process.env.VARRO_DEMO_WORKSPACE)
    throw new Error('The demo catalog requires an isolated recording profile');
  const preferences = parseModelPreferences({});
  for (const provider of edition.providers) {
    preferences.providerOrder.push(provider.id);
    if (provider.hidden) preferences.hiddenProviders.push(provider.id);
    if (!provider.catalogOnly) preferences.addedModels.push(`${provider.id}:*`);
    for (const model of provider.models) {
      const key = `${provider.id}:${model.id}`;
      preferences.modelOrder.push(key);
      preferences.addedModels.push(key);
      if ('hidden' in model && model.hidden) preferences.hiddenModels.push(key);
      if ('displayName' in model && model.displayName)
        preferences.modelDisplayNames[key] = model.displayName;
    }
  }
  const store = new ModelPreferencesStore(new HostPersistence(context.globalState));
  await store.migrateLegacy(preferences);
  // Pin one earlier session so the session list shows the pinned group.
  await context.workspaceState.update('varro.pinnedSessionIds', ['ses_guide']);
  return activateVarro(context);
}
