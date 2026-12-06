function requiredOption(options, name) {
  const value = options[name];
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Plugin options arrive as arbitrary JSON.
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`primary-model-router requires a non-empty string option: ${name}`);
  }
  return value.trim();
}

export default {
  id: 'primary-model-router',
  async setup(ctx) {
    const providerID = requiredOption(ctx.options, 'providerID');
    const fromModel = requiredOption(ctx.options, 'fromModel');
    const toModel = requiredOption(ctx.options, 'toModel');
    const variant = requiredOption(ctx.options, 'variant');

    await ctx.session.hook(
      'experimental.model.resolve',
      (event) => {
        if (event.kind === 'primary' && event.model.id === fromModel) {
          event.model = { providerID: event.model.providerID, id: toModel, variant };
        }
      },
      { providerID }
    );
  },
};
