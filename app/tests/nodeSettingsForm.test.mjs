import test from 'node:test';
import assert from 'node:assert/strict';
import { copiedSettings, readField, REVIEW_FIELDS, RUN_FIELDS, runSettingsSummary, unsupportedParams } from '../src/nodeSettingsForm.js';

test('a field outside its range or of the wrong type is refused beside it; blank means not set', () => {
  const maxTokens = RUN_FIELDS.find((f) => f.key === 'run_max_tokens');
  assert.deepEqual(readField(maxTokens, '4096'), { value: 4096 });
  assert.deepEqual(readField(maxTokens, ''), { value: null });
  assert.match(readField(maxTokens, '100').error, /between 256 and 131072/);
  assert.match(readField(maxTokens, '1.5').error, /whole number/);
  assert.deepEqual(readField({ type: 'float', min: 0, max: 2 }, '0.7'), { value: 0.7 });
  const exploration = REVIEW_FIELDS.find((f) => f.key === 'engine_exploration');
  assert.deepEqual(readField(exploration, 'high'), { value: 'high' });
  assert.ok(readField(exploration, 'huge').error);
  assert.deepEqual(readField({ type: 'bool' }, true), { value: true });
});

test('parameters the model does not list are flagged', () => {
  assert.deepEqual(unsupportedParams({ temperature: 0, seed: 42 }, [{ name: 'temperature' }]), ['seed']);
  assert.deepEqual(unsupportedParams({}, []), []);
});

test('the run-confirmation line names the model, Max tokens and what is sent', () => {
  assert.equal(runSettingsSummary('gpt-4o', '{"run_max_tokens":4096,"run_params":{"temperature":0,"seed":42}}'),
    'gpt-4o · Max tokens 4096 · temperature 0, seed 42');
  assert.equal(runSettingsSummary('', {}), 'no model · Max tokens default · no generation parameters sent');
});

test('copying takes the other node\'s model and settings', () => {
  const run = { runCredentialId: 'c1', runModel: 'gpt-4o', runSettings: '{"run_max_tokens":2048}' };
  assert.deepEqual(copiedSettings(run, 'run'), { credentialId: 'c1', model: 'gpt-4o', settings: { run_max_tokens: 2048 } });
  const score = { reviewCredentialId: 'c2', reviewModel: 'o3', reviewMethod: 'gepa', reviewSettings: { gepa_max_iterations: 20 } };
  assert.deepEqual(copiedSettings(score, 'score'), { credentialId: 'c2', model: 'o3', method: 'gepa', settings: { gepa_max_iterations: 20 } });
});
