import assert from 'node:assert/strict';
import test from 'node:test';

import {
  contentText,
  describeConfigOptions,
  flattenSelectOptions,
  resolveConfigValue,
} from '../src/protocol.js';

const MODEL_OPTION = {
  id: 'model',
  type: 'select',
  currentValue: '["fake","fake-model"]',
  options: [
    {
      group: 'fake',
      name: 'Fake',
      options: [
        { value: '["fake","fake-model"]', name: 'Fake Model' },
        { value: '["fake","fake-large"]', name: 'Fake Large' },
      ],
    },
  ],
};

test('protocol helpers: grouped select options', () => {
  const flat = flattenSelectOptions(MODEL_OPTION);
  assert.deepEqual(
    flat.map((entry) => entry.name),
    ['Fake Model', 'Fake Large'],
  );
  assert.equal(resolveConfigValue([MODEL_OPTION], 'model', 'Fake Large'), '["fake","fake-large"]');
  assert.equal(resolveConfigValue([MODEL_OPTION], 'model', '["fake","fake-model"]'), '["fake","fake-model"]');
  assert.equal(resolveConfigValue([MODEL_OPTION], 'model', 'not-a-value'), 'not-a-value');
  assert.equal(resolveConfigValue([MODEL_OPTION], 'unknown', 'x'), 'x');
  assert.match(describeConfigOptions([MODEL_OPTION]), /model=Fake Model/);
});

test('protocol helpers: content text', () => {
  assert.equal(contentText({ type: 'text', text: 'hi' }), 'hi');
  assert.equal(contentText({ type: 'image', data: '...' }), '');
  assert.equal(contentText(null), '');
});
