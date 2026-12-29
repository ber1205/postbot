import test from 'node:test';
import assert from 'node:assert/strict';
import { dramaMatchesWanted } from '../src/apex.js';

test('supply handoff accepts both manifest drama_key and legacy source:base_id', () => {
  const drama = { drama_key: 'd_abc', source: 'reelshort', base_id: '851558' };
  assert.equal(dramaMatchesWanted(new Set(['d_abc']), drama), true);
  assert.equal(dramaMatchesWanted(new Set(['reelshort:851558']), drama), true);
  assert.equal(dramaMatchesWanted(new Set(['reelshort:999999']), drama), false);
});
