import { test } from 'node:test';
import assert from 'node:assert/strict';
import { locationSearchTerms } from '../lib/trips/locationSearchTerms.js';
test('matches Lagos across neighborhood addresses without matching Nigeria alone', () => {
  const terms = locationSearchTerms('Ikeja, Lagos, Nigeria', 'Nigeria');
  assert(terms.some(term => 'lagos, nigeria'.includes(term)));
  assert(!terms.some(term => 'abuja, nigeria'.includes(term)));
});
test('preserves Madrid city and country-only searches', () => {
  assert.deepEqual(locationSearchTerms('Madrid, Spain', 'Spain'), ['madrid']);
  assert.deepEqual(locationSearchTerms('', 'Spain'), ['spain']);
});
