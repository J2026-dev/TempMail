import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedInt } from '../src/config.js';

test('boundedInt clamps values to resource limits and preserves in-range values', () => {
  assert.equal(boundedInt('1', 30, 1, 30), 1);
  assert.equal(boundedInt('30', 30, 1, 30), 30);
  assert.equal(boundedInt('31', 30, 1, 30), 30);
  assert.equal(boundedInt('1024', 30, 1, 30), 30);
  assert.equal(boundedInt('256', 256, 1, 256), 256);
  assert.equal(boundedInt('1024', 256, 1, 256), 256);
});

test('boundedInt falls back for malformed or unsafe values and clamps below minimum', () => {
  assert.equal(boundedInt(undefined, 30, 1, 30), 30);
  assert.equal(boundedInt('', 256, 1, 256), 256);
  assert.equal(boundedInt('1.5', 30, 1, 30), 30);
  assert.equal(boundedInt('not-a-number', 256, 1, 256), 256);
  assert.equal(boundedInt('9007199254740992', 256, 1, 256), 256);
  assert.equal(boundedInt('-4', 30, 1, 30), 1);
});
