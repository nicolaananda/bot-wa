require('dotenv').config();
const assert = require('node:assert/strict');
const { pool } = require('../config/postgres');
const { DurableIngress } = require('../lib/durable-ingress');
(async () => {
 const c = await pool.connect();
 try {
  await c.query('CREATE TEMP TABLE bot_ingress_control (singleton boolean, paused boolean)');
  await c.query('INSERT INTO bot_ingress_control VALUES(true,true)');
  await c.query(`CREATE TEMP TABLE bot_ingress_inbox (id bigserial, dedupe_key text UNIQUE,payload jsonb,status text DEFAULT 'pending',started_at timestamptz,completed_at timestamptz,claim_token uuid,worker_id text)`);
  const db = { query:(...args)=>c.query(...args), connect:async()=>({query:(...args)=>c.query(...args),release(){}}) };
  const worker = new DurableIngress(db);
  const payload = {payload:{id:'no-global-pause',from:'isolated-test-sender'}};
  assert.ok(await worker.admit(payload));
  assert.equal(await worker.admit(payload),null,'provider dedupe is retained');
  const row = await worker.claim();
  assert.ok(row,'stale paused=true must not block normal chat claims');
  await worker.finish(row,'completed');
  await worker.drain();
  assert.equal((await c.query('SELECT paused FROM bot_ingress_control')).rows[0].paused,true,'drain must not mutate global control');
  assert.equal(await worker.claim(),null,'local shutdown must still stop claims');
  console.log('PASS stale global pause ignored; dedupe, completion and local drain retained');
 } finally {
  await c.query('DROP TABLE IF EXISTS pg_temp.bot_ingress_inbox, pg_temp.bot_ingress_control');
  c.release(); await pool.end();
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
