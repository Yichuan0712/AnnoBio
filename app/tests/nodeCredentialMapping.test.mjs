import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCredentialUpdates, mappedNodeUpdates, missingCredentials, suggestedCredential } from '../src/nodeCredentialMapping.js';

const local = [
  { id: 'mine-mini', model: 'gpt-4o-mini', last_check_ok: true },
  { id: 'mine-claude', model: 'claude-sonnet', last_check_ok: false },
];
const state = {
  nodes: [
    { nodeId: 'g1', type: 'run', runName: 'Extract', runCredentialId: 'theirs-mini', runModel: 'gpt-4o-mini', runSettings: '{"run_max_tokens":4096}' },
    { nodeId: 'g2', type: 'run', runName: 'Again', runCredentialId: 'theirs-mini' },
    { nodeId: 'g3', type: 'run', runCredentialId: 'mine-claude' },
    { nodeId: 's1', type: 'promptReview', promptReviewName: 'Optimize', reviewCredentialId: 'theirs-o3', reviewModel: 'o3' },
    { nodeId: 'done', type: 'promptReview', reviewCredentialId: 'theirs-gone', reviewResult: '{"streamComplete":true}' },
    { nodeId: 'ev', type: 'score', reviewCredentialId: 'theirs-old' },
    { nodeId: 'p1', type: 'prompt' },
  ],
};

test('each missing credential is listed once, with its model name and the nodes using it (not a finished Optimize or an Evaluate)', () => {
  assert.deepEqual(missingCredentials(state, local), [
    { credentialId: 'theirs-mini', model: 'gpt-4o-mini', nodes: [{ nodeId: 'g1', kind: 'run', name: 'Extract' }, { nodeId: 'g2', kind: 'run', name: 'Again' }] },
    { credentialId: 'theirs-o3', model: 'o3', nodes: [{ nodeId: 's1', kind: 'promptReview', name: 'Optimize' }] },
  ]);
  assert.deepEqual(missingCredentials(state, [...local, { id: 'theirs-mini' }, { id: 'theirs-o3' }]), []);
});

test('a local credential with the same model name is preselected', () => {
  const [mini, o3] = missingCredentials(state, local);
  assert.equal(suggestedCredential(mini, local), 'mine-mini');
  assert.equal(suggestedCredential({ model: 'GPT-4O-MINI' }, local), 'mine-mini');
  assert.equal(suggestedCredential(o3, local), '');
});

test('a chosen credential is written with its model name; Choose later leaves the node without a model', () => {
  const missing = missingCredentials(state, local);
  const updates = mappedNodeUpdates(missing, { 'theirs-mini': 'mine-mini', 'theirs-o3': '' }, local);
  assert.deepEqual(updates, {
    g1: { kind: 'run', credentialId: 'mine-mini', model: 'gpt-4o-mini' },
    g2: { kind: 'run', credentialId: 'mine-mini', model: 'gpt-4o-mini' },
    s1: { kind: 'promptReview', credentialId: '', model: 'o3' },
  });
  const elements = { g1: { dataset: { runCredentialId: 'theirs-mini', runSettings: '{"run_max_tokens":4096}' } }, s1: { dataset: { reviewCredentialId: 'theirs-o3' } } };
  applyCredentialUpdates(updates, (id) => elements[id]);
  assert.deepEqual(elements.g1.dataset, { runCredentialId: 'mine-mini', runModel: 'gpt-4o-mini', runSettings: '{"run_max_tokens":4096}' });
  assert.deepEqual(elements.s1.dataset, { reviewModel: 'o3' });
});
