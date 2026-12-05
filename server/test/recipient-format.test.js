import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRecipients } from '../../web/src/lib/format.js';

test('recipient labels accept stored address objects and strings without showing duplicates', () => {
  const addresses = ['demo@example.com', { name: 'Demo', address: 'demo@example.com' }, { name: '', address: 'demo@example.com' }, null, { address: {} }, 'cc@example.com'];
  assert.equal(formatRecipients(addresses, { includeNames: true }), 'Demo <demo@example.com>, cc@example.com');
  assert.equal(formatRecipients(addresses), 'demo@example.com, cc@example.com');
  assert.equal(formatRecipients({ address: 'only@example.com' }), 'only@example.com');
  assert.equal(formatRecipients(undefined), '');
});
