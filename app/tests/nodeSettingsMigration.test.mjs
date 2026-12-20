import test from 'node:test';
import assert from 'node:assert/strict';
import { migrationNoticeLines, migrationNoticeText } from '../src/nodeSettingsMigration.js';

test('the one-time notice lists what each node got from Settings', () => {
  const written = [
    { type: 'run', name: 'Gen', values: { model: 'c1', run_max_tokens: 2048, run_params: { temperature: 0.3 } } },
    { type: 'score', name: 'Score', values: { method: 'gepa', gepa_max_iterations: 30 } },
  ];
  assert.deepEqual(migrationNoticeLines(written, (id) => (id === 'c1' ? 'gpt-4o' : id)), [
    'Generate "Gen": model gpt-4o, Max tokens 2048, generation parameters temperature 0.3',
    'Evaluate "Score": method gepa, gepa_max_iterations 30',
  ]);
  assert.match(migrationNoticeText(written), /now saved in the nodes/);
  assert.equal(migrationNoticeText([]), '');
});
