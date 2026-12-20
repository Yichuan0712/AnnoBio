import test from 'node:test';
import assert from 'node:assert/strict';
import { compileReviewInputs, compileRows, outputFieldLimits } from '../src/runInputBuilder.js';

test('allowed values are passed on as POST /api/run takes them', () => {
  assert.deepEqual(outputFieldLimits({ key: 'a', enum: ['x', 'y'] }), { enum: ['x', 'y'] });
  assert.deepEqual(outputFieldLimits({ key: 'a', enumFromInput: ' genes ' }), { enum_from_input: 'genes' });
  assert.deepEqual(outputFieldLimits({ key: 'a', enum: [] }), {});
  assert.deepEqual(outputFieldLimits({ key: 'a' }), {});
});

test('each sample carries its row\'s allowed values for fields that take them from an input', () => {
  const fields = [{ key: 'gene', enum_from_input: 'genes' }, { key: 'pick', enum_from_input: 'cands' }, { key: 'note' }];
  const samples = compileRows('Read {text} from {cands}', ['text', 'genes', 'c'], [['a', 'BRCA1;TP53', 'x\ny']], { text: 'text', cands: 'c' }, fields);
  assert.deepEqual(samples[0].enum_values, { gene: 'BRCA1;TP53', pick: 'x\ny' });
  assert.equal(samples[0].content[0].text, 'Read a from x\ny');
  const plain = compileRows('Read {text}', ['text'], [['a']], { text: 'text' });
  assert.equal(plain[0].enum_values, undefined);
  const review = compileReviewInputs('Read {genes}', [[0, { row: { row_input: { genes: 'A;B' } } }]], fields);
  assert.deepEqual(review[0].enum_values, { gene: 'A;B' });
});
