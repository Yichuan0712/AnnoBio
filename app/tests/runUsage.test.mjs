import test from 'node:test';
import assert from 'node:assert/strict';
import { addUsage, cleanUsage, readUsage, usageLabel } from '../src/runUsage.js';

test('usage is kept as numbers and only when calls were made', () => {
  assert.deepEqual(cleanUsage({ calls: 2, prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, model: 'm' }),
    { calls: 2, prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
  assert.equal(cleanUsage({ calls: 0, total_tokens: 0 }), null);
  assert.equal(cleanUsage(undefined), null);
  assert.deepEqual(readUsage('{"calls":1,"total_tokens":5}'), { calls: 1, total_tokens: 5 });
  assert.equal(readUsage('not json'), null);
});

test('a resumed part adds to the earlier part', () => {
  const first = { calls: 2, prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
  const rest = { calls: 1, prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, cached_tokens: 30 };
  assert.deepEqual(addUsage(first, rest), { calls: 3, prompt_tokens: 150, completion_tokens: 30, total_tokens: 180, cached_tokens: 30 });
  assert.deepEqual(addUsage(null, rest), cleanUsage(rest));
  assert.deepEqual(addUsage(first, null), first);
});

test('the Generate window label', () => {
  assert.equal(usageLabel({ calls: 20, prompt_tokens: 10000, completion_tokens: 2345, total_tokens: 12345 }), '12,345 tokens (10,000 in · 2,345 out) · 20 calls');
  assert.equal(usageLabel({ calls: 1, prompt_tokens: 5, completion_tokens: 1, total_tokens: 6, cached_tokens: 4 }), '6 tokens (5 in · 1 out · 4 cached) · 1 call');
  assert.equal(usageLabel(null), '');
});
