import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { pool } from '../src/db.js';
import agent from '../src/routes/agent.js';

test('Agent selects one authorized mailbox in SQL, validates queries and orders ties consistently', async t => {
  const owner = '10000000-0000-4000-8000-000000000001';
  const box = '10000000-0000-4000-8000-000000000002';
  let bound = null;
  const calls = [];
  t.mock.method(pool, 'query', async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes('FROM api_keys k')) return { rows: [{
      id:'key', user_id:owner, mailbox_id:bound, user_status:'active', scopes:['read'],
      owner_user_id:bound ? owner : null, domain_status:bound ? 'active' : null
    }] };
    if (sql.startsWith('UPDATE api_keys')) return { rows:[] };
    if (sql.includes('FROM mailboxes m')) {
      if (bound) {
        assert.match(sql, /AND m\.owner_user_id=\$2/);
        assert.doesNotMatch(sql, /mailbox_members/);
      } else {
        assert.match(sql, /mm\.user_id=\$\d/);
        assert.match(sql, /mm.permission=ANY/);
      }
      assert.match(sql, /m.deleted_at IS NULL AND m.disabled=false/);
      assert.match(sql, /d.status='active'/);
      assert.doesNotMatch(sql, /DISTINCT/);
      if (params.includes('other@example.net')) return { rows:[] };
      return { rows:[{id:box,address:'box@example.net'}] };
    }
    if (sql.includes('FROM messages')) return {rows:[]};
    throw new Error('Unexpected query: '+sql);
  });
  const app = express();
  app.use(agent);
  app.use((error,req,res,next) => res.status(error.name==='ZodError'?400:error.status||500).json({code:error.code,message:error.message}));
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const request = path=>fetch('http://127.0.0.1:'+server.address().port+path,{headers:{Authorization:'Bearer tm_synthetic-test'}});
  const first = await request('/inbox?address=BOX%40example.net&unread=false');
  assert.equal(first.status,200,await first.text());
  let selection = calls.find(call=>call.sql.includes('FROM mailboxes m'));
  assert.match(selection.sql,/lower\(m\.address\)=\$3/);
  assert.match(selection.sql,/ORDER BY m.created_at DESC,m.id DESC LIMIT 1/);
  assert.deepEqual(selection.params,[owner,['read','write','manage'],'box@example.net']);
  assert.match(calls.at(-1).sql,/is_unread=false/);
  assert.match(calls.at(-1).sql,/ORDER BY received_at DESC,id DESC LIMIT/);
  for (const path of ['/latest','/code']) {
    assert.equal((await request(path)).status,200);
    assert.match(calls.at(-1).sql,/ORDER BY received_at DESC,id DESC LIMIT 1/);
  }
  calls.length=0;
  assert.equal((await request('/inbox?address=other%40example.net')).status,403);
  assert.ok(!calls.some(call=>call.sql.includes('FROM messages')));
  for (const path of ['/inbox?limit=1e2','/inbox?limit=10&limit=20','/inbox?address=a&address=b']) {
    calls.length=0;
    assert.equal((await request(path)).status,400,path);
    assert.ok(!calls.some(call=>call.sql.includes('FROM mailboxes m')||call.sql.includes('FROM messages')));
  }
  bound=box; calls.length=0;
  assert.equal((await request('/latest?address=box%40example.net')).status,200);
  selection=calls.find(call=>call.sql.includes('FROM mailboxes m'));
  assert.match(selection.sql,/m\.id=\$1/);
  assert.match(selection.sql,/lower\(m\.address\)=\$3/);
  assert.deepEqual(selection.params,[box,owner,'box@example.net']);
});
