import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { pool } from '../src/db.js';
import admin from '../src/routes/admin.js';

const box = 'c592ca30-2ee9-475e-97f9-99ac429a02e7';
const routes = [
  ['/messages?recipient=owner&sender=sender&keyword=invoice&folder=spam', ['%owner%', '%sender%', '%invoice%', 'spam'], /m.received_at DESC, m.id DESC/, /mb.address ILIKE/],
  ['/users?search=owner', ['%owner%'], /u.created_at DESC, u.id DESC/, /u.email ILIKE/],
  ['/mailboxes?search=owner', ['%owner%'], /m.created_at DESC, m.id DESC/, /m.deleted_at IS NULL/],
  ['/mailboxes/deleted?search=owner', ['%owner%'], /m.deleted_at DESC, m.id DESC/, /m.deleted_at IS NOT NULL/],
  [`/mailboxes/${box}/messages?folder=spam&search=invoice`, [box, 'spam', '%invoice%'], /m.received_at DESC, m.id DESC/, /m.mailbox_id=\$1 AND m.folder=\$2/],
  ['/queue?status=failed', ['failed'], /q.created_at DESC, q.id DESC/, /q.status=\$1/],
  ['/audit?action=login', ['%login%'], /a.created_at DESC, a.id DESC/, /action ILIKE/],
];

test('all admin lists retain filtered totals on empty later pages and use deterministic ordering', async t => {
  const calls = [];
  t.mock.method(pool, 'query', async (sql, args = []) => {
    calls.push({sql, args});
    if (sql.startsWith('SELECT count(*)::int AS count')) return {rows:[{count:2}]};
    if (sql.startsWith('SELECT id,address FROM mailboxes')) return {rows:[{id:box, address:'owner@example.net'}]};
    if (sql.startsWith('SELECT count(*)::int AS total')) return {rows:[{total:43}]};
    return {rows:args.at(-1) === 0 ? [{id:box,total:43}] : []};
  });
  const app = express();
  app.use((req,res,next) => {req.session={userId:box,role:req.get('x-role') || 'admin'}; next();});
  app.use(admin);
  app.use((error,req,res,next) => res.status(error.status || (error.name==='ZodError' ? 400 : 500)).json({error:error.message}));
  const server = app.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening',resolve));
  t.after(() => new Promise(resolve=>server.close(resolve)));
  const base = 'http://127.0.0.1:'+server.address().port;
  for (const [path, filters, order, predicate] of routes) {
    for (const page of [1,5,2147483647]) {
      calls.length=0;
      const response = await fetch(base+path+`&page=${page}&limit=10`);
      assert.equal(response.status,200,path);
      const {data}=await response.json();
      assert.equal(data.total,43,path);
      assert.equal(data.items.length,page===1 ? 1 : 0,path);
      const list = calls.find(call=>call.sql.includes(' OFFSET '));
      assert.ok(list,path);
      assert.doesNotMatch(list.sql,/OVER\(\)/);
      assert.match(list.sql,order);
      assert.match(list.sql,predicate);
      assert.deepEqual(list.args,[...filters,10,(page-1)*10]);
      assert.ok(Number.isSafeInteger(list.args.at(-1)));
      const counts=calls.filter(call=>call.sql.startsWith('SELECT count(*)::int AS total'));
      assert.equal(counts.length,page===1 ? 0 : 1);
      if (counts.length) {
        assert.deepEqual(counts[0].args,filters);
        assert.match(counts[0].sql,predicate);
        assert.doesNotMatch(counts[0].sql,/LIMIT|OFFSET/);
      }
    }
    const oversized = path.startsWith('/audit?') ? 'limit=201' : 'limit=101';
    for (const query of ['page=0','page=-1','page=1.5','page=2147483648','page=1e2','page=0x10','page=','page=1&page=2','limit=0',oversized,'limit=1&limit=2','limit=']) {
      calls.length=0;
      const response=await fetch(base+path+'&'+query);
      assert.equal(response.status,400,path+' '+query);
      assert.equal(calls.length,0,'reject invalid input before querying');
      await response.text();
    }
  }
  for (const range of [
    'from=2026-12-15&to=2026-12-15',
    'from=2024-02-29&to=2024-03-01',
    'from=2024-02-29', 'to=2024-02-29'
  ]) {
    calls.length=0;
    const response=await fetch(base+'/messages?'+range);
    assert.equal(response.status,200,range);
    await response.text();
    assert.equal(calls.length,1);
    const dates=[...new URLSearchParams(range).values()];
    assert.deepEqual(calls[0].args.slice(0,-2),dates);
    if(range.includes('to=')) assert.match(calls[0].sql,/received_at < \(\$\d+::date \+ interval '1 day'\)/);
  }
  for (const range of [
    'from=2026-12-16&to=2026-12-15',
    'from=2025-02-29', 'to=2026-02-30', 'from=2026-13-01',
    'from=2026-01-32', 'from=2026-1-01', 'from=not-a-date'
  ]) {
    calls.length=0;
    const response=await fetch(base+'/messages?'+range);
    assert.equal(response.status,400,range);
    await response.text();
    assert.equal(calls.length,0,'reject invalid date range before querying');
  }
  calls.length=0;
  assert.equal((await fetch(base+'/messages',{headers:{'x-role':'user'}})).status,403);
  assert.equal(calls.length,0);
});
