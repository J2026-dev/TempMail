import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { pool } from '../src/db.js';
import mailboxRoutes from '../src/routes/mailboxes.js';

const mailboxId = '10000000-0000-4000-8000-000000000001';
const ownerId = '20000000-0000-4000-8000-000000000001';
const candidates = [
  { id: '30000000-0000-4000-8000-000000000001', email: 'first@example.test', display_name: 'First' },
  { id: '30000000-0000-4000-8000-000000000002', email: 'second@example.test', display_name: 'Second' }
];

async function startApp(t, initialMembers) {
  const members = new Map(initialMembers.map((user) => [user.id, 'read']));
  const revoked = [];
  let lockTail = Promise.resolve();

  t.mock.method(pool, 'query', async (sql, args = []) => {
    if (sql.includes('LEFT JOIN mailbox_members')) {
      return { rows: [{ id: mailboxId, owner_user_id: ownerId, disabled: false, domain_status: 'active' }] };
    }
    if (sql.startsWith('SELECT id,email,display_name FROM users')) {
      const user = candidates.find((candidate) => candidate.email === args[0]);
      return { rows: user ? [user] : [] };
    }
    if (sql.includes('INSERT INTO audit_logs')) return { rows: [] };
    assert.fail(`Unexpected pool query: ${sql}`);
  });

  t.mock.method(pool, 'connect', async () => {
    let unlock;
    return {
      release() { assert.equal(unlock, undefined, 'transaction must release the mailbox lock'); },
      async query(sql, args = []) {
        if (sql === 'BEGIN') return { rows: [] };
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          unlock?.();
          unlock = undefined;
          return { rows: [] };
        }
        if (sql.includes('FROM mailboxes') && sql.includes('FOR UPDATE')) {
          const previous = lockTail;
          lockTail = new Promise((resolve) => { unlock = resolve; });
          await previous;
          return { rows: [{ owner_user_id: ownerId }] };
        }
        if (sql.startsWith('SELECT 1 FROM mailbox_members')) {
          return { rows: members.has(args[1]) ? [{ '?column?': 1 }] : [] };
        }
        if (sql.startsWith('SELECT count(*)::int AS n FROM mailbox_members')) {
          return { rows: [{ n: members.size }] };
        }
        if (sql.startsWith('DELETE FROM telegram_')) {
          revoked.push([sql.split(' ')[2], ...args]);
          return { rows: [] };
        }
        if (sql.startsWith('DELETE FROM mailbox_members')) return { rows: members.delete(args[1]) ? [{ user_id: args[1] }] : [] };
        if (sql.startsWith('INSERT INTO mailbox_members')) {
          members.set(args[1], args[2]);
          return { rows: [] };
        }
        assert.fail(`Unexpected transaction query: ${sql}`);
      }
    };
  });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.session = { userId: ownerId }; next(); });
  app.use('/mailboxes', mailboxRoutes);
  app.use((error, req, res, next) => res.status(error.status || 500).json({ code: error.code, error: error.message }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  return {
    members, revoked,
    remove: user => fetch(`http://127.0.0.1:${server.address().port}/mailboxes/${mailboxId}/members/${user.id}`, { method: 'DELETE' }),
    invite: async (email, permission = 'read') => fetch(`http://127.0.0.1:${server.address().port}/mailboxes/${mailboxId}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, permission })
    })
  };
}

test('concurrent invitations serialize the 49-to-50 member quota check', async (t) => {
  const initialMembers = Array.from({ length: 49 }, (_, index) => ({ id: `40000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}` }));
  const { members, invite } = await startApp(t, initialMembers);

  const responses = await Promise.all(candidates.map(({ email }) => invite(email)));
  assert.deepEqual(responses.map((response) => response.status).sort(), [201, 409]);
  const rejected = responses.find((response) => response.status === 409);
  assert.equal((await rejected.json()).code, 'member_quota');
  assert.equal(members.size, 50, 'only one concurrent invitation may consume the final slot');
});

test('updating an existing member permission succeeds when the mailbox is at the 50-member limit', async (t) => {
  const existing = { ...candidates[0] };
  const initialMembers = [existing, ...Array.from({ length: 49 }, (_, index) => ({ id: `50000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}` }))];
  const { members, invite } = await startApp(t, initialMembers);

  const response = await invite(existing.email, 'manage');
  const payload = await response.json();
  assert.equal(response.status, 201, JSON.stringify(payload));
  assert.equal(payload.data.permission, 'manage');
  assert.equal(members.size, 50, 'updating an existing member must not consume another slot');
  assert.equal(members.get(existing.id), 'manage');
});

test('downgrade and removal revoke only this member’s Telegram authorizations', async t => {
  const user = candidates[0];
  const { invite, remove, revoked } = await startApp(t, [user]);
  for (const act of [() => invite(user.email, 'read'), () => remove(user)]) {
    assert.equal((await invite(user.email, 'manage')).status, 201);
    assert.ok((await act()).ok);
    assert.deepEqual(revoked.splice(0), ['telegram_bind_codes', 'telegram_links', 'telegram_link_trash'].map(name => [name, mailboxId, user.id]));
  }
});
