// In Node, Solid resolves to its server build, where effects never run. A test would then pass
// without checking any reactivity.
throw new Error(
  'This test loads Solid, so it must run in jsdom. Remove it from webviewLogicTests in vitest.config.mts.'
);
