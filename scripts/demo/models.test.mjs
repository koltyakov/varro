import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveEdition } from './models.mjs';

const opus = {
  providerID: 'claude-agent',
  id: 'opus',
  name: 'Claude Opus 5.7',
  limit: { context: 432000 },
  status: 'active',
  enabled: true,
};
const astra = {
  ...opus,
  providerID: 'openai',
  id: 'gpt-6.10-astra',
  name: 'GPT-6.10 Astra',
  capabilities: { input: ['image', 'audio'] },
  settings: { private: 'local-only' },
};

test('uses the current Opus alias and highest available standard Astra version', () => {
  const edition = resolveEdition([
    opus,
    { ...astra, id: 'gpt-6.9-astra' },
    { ...astra, id: 'gpt-7-astra', enabled: false },
    { ...astra, id: 'gpt-8-astra', status: 'deprecated' },
    { ...astra, id: 'gpt-9-astra-fast' },
    astra,
  ]);
  const [claude, openai] = edition.providers;
  assert.equal(claude.models[0].name, 'Opus 5.7');
  assert.equal(claude.models[0].context, 432000);
  assert.equal(edition.releaseModel.modelID, astra.id);
  assert.equal(openai.models[0].name, astra.name);
  assert.equal(openai.models[0].audio, true);
  assert.ok(!JSON.stringify(edition).includes('local-only'));
});

test('stops before recording when either featured model is unavailable', () => {
  assert.throws(() => resolveEdition([astra]), /claude-agent\/opus/);
  assert.throws(() => resolveEdition([opus]), /Astra/);
});
