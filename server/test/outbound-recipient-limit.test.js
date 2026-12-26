import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverMessage } from '../src/mail/mailer.js';

test('outbound delivery defensively rejects more than 20 unique recipients before network or database work', async () => {
  const to_addresses = Array.from({ length: 21 }, (_, index) => 'user' + index + '@example.net');
  await assert.rejects(() => deliverMessage({ sent: { to_addresses, cc_addresses: [], bcc_addresses: [] } }), /最多允许 20 位收件人/);
});
