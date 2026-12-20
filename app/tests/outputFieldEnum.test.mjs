import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedValuesError, allowedValuesLabel, fieldAllowedValues, parseAllowedValuesText } from '../src/outputFieldEnum.js';
import { outputFieldLimits } from '../src/runInputBuilder.js';

test('only str and list_str fields keep allowed values, in the canvas form', () => {
  assert.deepEqual(fieldAllowedValues({ type: 'str', enum: ['yes', 'no'] }), { enum: ['yes', 'no'] });
  assert.deepEqual(fieldAllowedValues({ type: 'list_str', enum_from_input: ' genes ' }), { enumFromInput: 'genes' });
  assert.deepEqual(fieldAllowedValues({ type: 'float', enum: ['1'] }), {});
  assert.deepEqual(fieldAllowedValues({ type: 'str' }), {});
  assert.deepEqual(fieldAllowedValues({ key: 'old field' }), {});
  // What the field editor saves is what a run sends.
  assert.deepEqual(outputFieldLimits({ type: 'str', ...fieldAllowedValues({ type: 'str', enumFromInput: 'genes' }) }), { enum_from_input: 'genes' });
});

test('typed values split by line, else by ";" or ","; duplicates and an empty list are errors', () => {
  assert.deepEqual(parseAllowedValuesText(' yes \nno\n\nunclear '), ['yes', 'no', 'unclear']);
  assert.deepEqual(parseAllowedValuesText('a; b'), ['a', 'b']);
  assert.deepEqual(parseAllowedValuesText('a, b'), ['a', 'b']);
  assert.equal(allowedValuesError([]), 'Enter at least one allowed value.');
  assert.match(allowedValuesError(['a', 'a']), /twice/);
  assert.equal(allowedValuesError(['a', 'b']), '');
});

test('the field card says how the values are limited', () => {
  assert.equal(allowedValuesLabel({ type: 'str', enum: ['a', 'b', 'c'] }), '3 allowed values');
  assert.equal(allowedValuesLabel({ type: 'str', enum: ['a'] }), '1 allowed value');
  assert.equal(allowedValuesLabel({ type: 'list_str', enumFromInput: 'genes' }), 'allowed values from {genes}');
  assert.equal(allowedValuesLabel({ type: 'float' }), '');
});
