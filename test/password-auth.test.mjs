import test from 'node:test';
import assert from 'node:assert/strict';
import { passwordMatches, SHARED_LOGIN } from '../src/runtime/password-auth.js';

test('all authenticated visitors use one shared data namespace', () => {
  assert.equal(SHARED_LOGIN, 'shared');
});

test('configured password comparison accepts only the exact non-empty value', () => {
  assert.equal(passwordMatches('example-passcode', 'example-passcode'), true);
  assert.equal(passwordMatches('wrong-passcode', 'example-passcode'), false);
  assert.equal(passwordMatches('', 'example-passcode'), false);
  assert.equal(passwordMatches('example-passcode', ''), false);
  assert.equal(passwordMatches(123456, '123456'), false);
  assert.equal(passwordMatches('x'.repeat(257), 'x'.repeat(257)), false);
});
