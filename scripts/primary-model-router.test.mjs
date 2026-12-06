import assert from 'node:assert/strict';
import test from 'node:test';
import router from '../examples/primary-model-router/server.js';

const options = { providerID: 'fixture', fromModel: 'small', toModel: 'large', variant: 'high' };
const selected = Object.freeze({ providerID: 'fixture', id: 'small', variant: 'low' });

test('registers a same-provider hook and replaces only primary requests for the selected model', async () => {
  let resolve;
  await router.setup({
    options,
    session: {
      hook(name, callback, scope) {
        assert.equal(name, 'experimental.model.resolve');
        assert.deepEqual(scope, { providerID: 'fixture' });
        resolve = callback;
      },
    },
  });

  for (const kind of ['title', 'generate', 'compaction', 'primary', 'primary']) {
    const event = { kind, model: selected };
    resolve(event);
    if (kind === 'primary') {
      assert.deepEqual(event.model, { providerID: 'fixture', id: 'large', variant: 'high' });
    } else {
      assert.equal(event.model, selected);
    }
  }
  const other = { ...selected, id: 'manual' };
  const event = { kind: 'primary', model: other };
  resolve(event);
  assert.equal(event.model, other);
});

test('rejects incomplete routing options before registering a hook', async () => {
  for (const name of Object.keys(options)) {
    await assert.rejects(router.setup({ options: { ...options, [name]: ' ' } }), {
      message: `primary-model-router requires a non-empty string option: ${name}`,
    });
  }
});
