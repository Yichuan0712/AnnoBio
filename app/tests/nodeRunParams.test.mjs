import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeRunParams, readRunSettings, unsupportedRunParams, withNodeRunParams } from '../src/nodeRunParams.js';

test('a Generate reads its own generation parameters from its runSettings (JSON or object)', () => {
  assert.deepEqual(nodeRunParams(JSON.stringify({ run_params: { temperature: 0, seed: 1 } })), { temperature: 0, seed: 1 });
  assert.deepEqual(nodeRunParams({ run_params: { seed: 2 } }), { seed: 2 });
  assert.deepEqual(nodeRunParams(undefined), {});
  assert.deepEqual(nodeRunParams('not json'), {});
  assert.deepEqual(readRunSettings('[1]'), {});
});

test('saving sets run_params exactly, keeps other settings, and removes what is cleared', () => {
  const saved = JSON.stringify({ run_max_tokens: 900, run_params: { temperature: 1 } });
  assert.deepEqual(withNodeRunParams(saved, { temperature: 0, seed: null, top_p: '' }), { run_max_tokens: 900, run_params: { temperature: 0 } });
  assert.deepEqual(withNodeRunParams(saved, { temperature: null }), { run_max_tokens: 900 });
  assert.equal(withNodeRunParams(JSON.stringify({ run_params: { seed: 1 } }), { seed: null }), null);
  assert.equal(withNodeRunParams(undefined, {}), null);
});

test('parameters the node\'s model does not list are flagged', () => {
  const specs = [{ name: 'temperature' }, { name: 'top_p' }];
  assert.deepEqual(unsupportedRunParams({ temperature: 0, seed: 1 }, specs), ['seed']);
  assert.deepEqual(unsupportedRunParams({ seed: 1 }, []), ['seed']);
  assert.deepEqual(unsupportedRunParams({}, specs), []);
});
