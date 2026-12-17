import assert from 'node:assert/strict';
import test from 'node:test';
import { pool } from '../src/db.js';
import { resolveMailboxes } from '../src/mail/parser.js';

test('batch mailbox resolution uses the final @ for catch-all domains and normalizes duplicate recipients', async (t) => {
  const requested = ['one@domain.test', '"user@tag"@domain.test'];
  t.mock.method(pool, 'query', async (sql, args) => {
    assert.match(sql, /regexp_replace\(r\.address, '\^\.\*@', ''\)/);
    assert.match(sql, /ORDER BY requested_address, priority/);
    assert.match(sql, /lower\(m\.address\)=r\.address/);
    assert.match(sql, /lower\(a\.address\)=r\.address/);
    assert.match(sql, /m\.domain_id=d\.id/);
    assert.deepEqual(args, [['one@domain.test', '"user@tag"@domain.test']]);
    return { rows: [
      { requested_address: 'one@domain.test', priority: 1, id: 'direct', address: 'one@domain.test' },
      { requested_address: '"user@tag"@domain.test', priority: 3, id: 'catch-all', address: 'inbox@domain.test' }
    ] };
  });

  const resolved = await resolveMailboxes([...requested, requested[1].toUpperCase()]);
  assert.equal(resolved.get('one@domain.test').mailbox.id, 'direct');
  assert.equal(resolved.get('"user@tag"@domain.test').mailbox.id, 'catch-all');
  assert.equal(resolved.get('"user@tag"@domain.test').originalAddress, '"user@tag"@domain.test');
});
