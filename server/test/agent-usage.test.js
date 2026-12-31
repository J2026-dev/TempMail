import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { pool } from '../src/db.js';
import { agentAuth } from '../src/middleware/agent-auth.js';

test('Agent usage timestamps use a database conditional update without skipping authentication', async t => {
  let reads=0,updates=0;
  t.mock.method(pool,'query',async(sql,args)=>{
    if(sql.includes('FROM api_keys k')){reads++;assert.match(sql,/k.revoked_at IS NULL/);return {rows:[{id:'key',user_id:'owner',user_status:'active',scopes:['read']}]};}
    assert.match(sql,/UPDATE api_keys SET last_used_at=now\(\) WHERE id=\$1/);
    assert.match(sql,/last_used_at IS NULL OR last_used_at < now\(\) - interval '1 minute'/);
    assert.deepEqual(args,['key']);updates++;return {rows:[],rowCount:updates===1?1:0};
  });
  const app=express();app.get('/',agentAuth,(req,res)=>res.json(req.apiKey));
  app.use((error,req,res,next)=>res.status(error.status||500).json({code:error.code}));
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  for(let i=0;i<3;i++){const response=await fetch(base,{headers:{authorization:'Bearer tm_fixture'}});assert.equal(response.status,200);await response.text();}
  assert.equal(reads,3);assert.equal(updates,3);
  assert.equal((await fetch(base)).status,401);assert.equal(reads,3);
});
