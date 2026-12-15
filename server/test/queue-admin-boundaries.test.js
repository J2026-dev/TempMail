import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { pool } from '../src/db.js';
import admin from '../src/routes/admin.js';

test('admin retry/cancel commit both statuses, roll back failures, and reject worker claims', async t => {
  const mailbox='c592ca30-2ee9-475e-97f9-99ac429a02e7', sent='38a1a2b5-67d7-4b88-bf67-39a48df7e5ce';
  let state, failSecond, workerWins, calls, audited;
  t.mock.method(pool,'query',async (sql,args)=>{
    if(sql.includes('SELECT sm.mailbox_id')) return {rows:[{mailbox_id:mailbox}]};
    if(sql.includes('SELECT m.id,m.address,m.deleted_at')) return {rows:[{id:mailbox,can_send:true,domain_status:'active'}]};
    if(sql.includes('INSERT INTO audit_logs')) {audited++;return {rows:[]};}
    assert.fail('Queue writes must use a transaction: '+sql);
  });
  t.mock.method(pool,'connect',async ()=>{
    let staged;
    return {
      release(){calls.push('release');},
      async query(sql,args){
        calls.push(sql);
        if(sql==='BEGIN'){if(workerWins) state={queue:'sending',sent:'sending'};staged={...state};return {};}
        if(sql==='COMMIT'){state=staged;return {};}
        if(sql==='ROLLBACK') return {};
        if(sql.startsWith('UPDATE outbound_queue')) {
          const retry=sql.includes("SET status='queued'");
          assert.match(sql,retry ? /status IN \('failed','retry'\)/ : /status IN \('queued','retry'\)/);
          if(!(retry?['failed','retry']:['queued','retry']).includes(staged.queue)) return {rows:[]};
          staged.queue=retry?'queued':'failed';return {rows:[{sent_message_id:sent}]};
        }
        if(sql.startsWith('UPDATE sent_messages')){
          assert.deepEqual(args,[sent]);
          if(failSecond) throw Error('simulated database failure');
          staged.sent=sql.includes("status='queued'")?'queued':'failed';return {rows:[]};
        }
        assert.fail('Unexpected transactional SQL: '+sql);
      }
    };
  });
  const app=express();app.use((req,res,next)=>{req.session={userId:mailbox,role:'admin'};next();},admin);
  app.use((error,req,res,next)=>res.status(error.status||500).json({code:error.code}));
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(()=>new Promise(r=>server.close(r)));
  for(const action of ['retry','cancel']) for(const mode of ['success','second-fails','worker-wins']) {
    state={queue:action==='retry'?'failed':'queued',sent:action==='retry'?'failed':'queued'};
    const before={...state};failSecond=mode==='second-fails';workerWins=mode==='worker-wins';calls=[];audited=0;
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/queue/'+sent+'/'+action,{method:'POST'});
    assert.equal(response.status,mode==='success'?200:mode==='worker-wins'?409:500);
    await response.text();
    assert.equal(calls[0],'BEGIN');assert.equal(calls.at(-1),'release');
    assert.equal(calls.at(-2),mode==='success'?'COMMIT':'ROLLBACK');
    assert.equal(audited,mode==='success'?1:0);
    assert.deepEqual(state,mode==='worker-wins'?{queue:'sending',sent:'sending'}:mode==='second-fails'?before:{queue:action==='retry'?'queued':'failed',sent:action==='retry'?'queued':'failed'});
  }
});
