import template from './edition.json' with { type: 'json' };

// Only public model fields belong in the extension bundle and recording manifest.
export function resolveEdition(catalog) {
  const edition = structuredClone(template);
  const available = catalog.filter((model) => model.enabled && model.status === 'active');
  const claude = edition.providers.find((provider) => provider.id === 'claude-agent');
  claude.models = claude.models.flatMap((row) => {
    const model = available.find((m) => m.providerID === claude.id && m.id === row.id);
    if (!model) {
      if (row.id === edition.openingModel.modelID)
        throw new Error(`Missing active ${claude.id}/${row.id} in the OpenCode catalog`);
      return [];
    }
    return [{ ...row, name: model.name.replace(/^Claude /, ''), context: model.limit.context }];
  });

  const openai = edition.providers.find((provider) => provider.id === 'openai');
  const models = available.filter((model) => model.providerID === openai.id);
  const astra = models
    .filter((model) => /^gpt-\d+(?:\.\d+)*-astra$/.test(model.id))
    .toSorted((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }))[0];
  if (!astra) throw new Error('Missing active OpenAI Astra model in the OpenCode catalog');
  const fast = models.find((model) => model.id === `${astra.id}-fast`);
  for (const model of [fast, astra]) {
    if (!model) continue;
    openai.models.unshift({
      id: model.id,
      name: model.name,
      context: model.limit.context,
      audio: model.capabilities.input.includes('audio'),
      hidden: model === fast,
    });
  }
  edition.releaseModel = { providerID: openai.id, modelID: astra.id, variant: 'high' };
  return edition;
}
