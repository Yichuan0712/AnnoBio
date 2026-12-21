import test from 'node:test';
import assert from 'node:assert/strict';
import { choiceHelp, foldedRunSummary, readField, REVIEW_FIELDS, RUN_FIELDS, runSettingsSummary, unsupportedParams } from '../src/nodeSettingsForm.js';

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

test('a Generate may choose how it asks for structured output; blank is automatic', () => {
  const mode = RUN_FIELDS.find((f) => f.key === 'run_structured_mode');
  for (const value of ['json_schema', 'tool', 'json_object', 'prompt', 'text']) assert.deepEqual(readField(mode, value), { value });
  assert.deepEqual(readField(mode, ''), { value: null });
  assert.ok(readField(mode, 'strict').error);
  assert.match(foldedRunSummary('gpt-4o', { run_structured_mode: 'prompt' }), /Structured output: Output fields described after the prompt/);
  assert.match(foldedRunSummary('gpt-4o', { run_structured_mode: 'json_schema' }), /Structured output: Strict schema(?! :)/);
  assert.doesNotMatch(foldedRunSummary('gpt-4o', {}), /Structured output/);
});

test('each Structured output choice has a readable label and a line saying what it sends', () => {
  const mode = RUN_FIELDS.find((f) => f.key === 'run_structured_mode');
  for (const value of ['', ...mode.choices]) {
    assert.ok(mode.choiceLabels[value] && mode.choiceLabels[value] !== value, `label for "${value}"`);
    assert.ok(choiceHelp(mode, value).length > 20, `help for "${value}"`);
  }
  assert.equal(choiceHelp(mode, undefined), choiceHelp(mode, ''));
  assert.match(choiceHelp(mode, 'text'), /one row and one text field/);
});

test('a Generate may send a system prompt, kept exactly as written; blank sends none', () => {
  const field = RUN_FIELDS.find((f) => f.key === 'run_system_prompt');
  const written = '  You are a curator.\n\nKeep {braces}.\n';
  assert.deepEqual(readField(field, written), { value: written });
  assert.deepEqual(readField(field, ''), { value: null });
  assert.deepEqual(readField(field, ' \n '), { value: null });
  assert.ok(readField(field, 'x'.repeat(field.maxLength + 1)).error);
  assert.match(foldedRunSummary('gpt-4o', { run_system_prompt: 'S' }), /System prompt/);
  assert.doesNotMatch(foldedRunSummary('gpt-4o', {}), /System prompt/);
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
