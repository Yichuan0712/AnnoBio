import test from 'node:test';
import assert from 'node:assert/strict';
import { fieldAllowedValues, fieldMinItems } from '../src/outputFieldEnum.js';
import { outputFieldLimits } from '../src/runInputBuilder.js';

test('list fields keep "at least N items" in the canvas form, other types drop it', () => {
  assert.equal(fieldMinItems({ type: 'list_str', minItems: 1 }), 1);
  assert.equal(fieldMinItems({ type: 'list_float', min_items: 2 }), 2);
  assert.equal(fieldMinItems({ type: 'str', minItems: 1 }), 0);
  assert.equal(fieldMinItems({ type: 'list_str', minItems: '1' }), 0);
  assert.deepEqual(fieldAllowedValues({ type: 'list_str', enumFromInput: 'genes', minItems: 1 }), { enumFromInput: 'genes', minItems: 1 });
  assert.deepEqual(fieldAllowedValues({ type: 'list_float', min_items: 1 }), { minItems: 1 });
  assert.deepEqual(fieldAllowedValues({ type: 'str', minItems: 1 }), {});
});

test('a run sends min_items for list fields only', () => {
  const field = { key: 'g', type: 'list_str', ...fieldAllowedValues({ type: 'list_str', enumFromInput: 'genes', minItems: 1 }) };
  assert.deepEqual(outputFieldLimits(field), { enum_from_input: 'genes', min_items: 1 });
  assert.deepEqual(outputFieldLimits({ key: 'a', type: 'str', minItems: 1 }), {});
});
