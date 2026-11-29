import assert from 'node:assert/strict';
import { test } from 'node:test';
import { originalLink } from '../../apps/web/src/routes.mjs';

test('both Sheii navigation links use the quiz route and Afiș has its own results route', () => {
  assert.equal(originalLink('V2-Sheii.dc.html'), '/sheii/');
  assert.equal(originalLink('Sheii-Quiz.dc.html'), '/sheii/');
  assert.equal(originalLink('Sheii-Rezultate.dc.html'), '/sheii-results/');
});
