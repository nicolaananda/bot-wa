require('dotenv').config();
const assert=require('node:assert/strict');
const {pool}=require('../config/postgres');
const {DurableIngress}=require('../lib/durable-ingress');
(async()=>{
 const c=await pool.connect();
 try {
 await c.query('BEGIN');
 await c.query('CREATE TEMP TABLE bot_ingress_control (singleton boolean, paused boolean)');
 await c.query('INSERT INTO bot_ingress_control VALUES(true,false)');
 await c.query(`CREATE TEMP TABLE bot_ingress_inbox (id bigserial, dedupe_key text UNIQUE,payload jsonb,status text DEFAULT 'pending',started_at timestamptz,completed_at timestamptz,claim_token uuid,worker_id text)`);
 const db={query:(...a)=>c.query(...a),connect:async()=>({query:(...a)=>c.query(...a),release(){}})};
 // Claim uses transactions; TEMP fixtures keep every business table untouched.
 const worker=new DurableIngress(db);
 await worker.admit({payload:{id:'A1',from:'sender-A',chat_id:'group',body:'payment'}});
 await worker.admit({payload:{id:'A2',from:'sender-A',chat_id:'group',body:'second purchase'}});
 await worker.admit({payload:{id:'B1',from:'sender-B',chat_id:'group',body:'rekap'}});
 const a=await worker.claim(); const b=await worker.claim();
 assert.equal(a.payload.payload.id,'A1');
 assert.equal(b?.payload.payload.id,'B1','unrelated sender rekap must bypass waiting payment, without concurrent same-sender purchase');
 assert.equal(await worker.claim(),null);
 await worker.finish(a,'completed');
 assert.equal((await worker.claim()).payload.payload.id,'A2');
 console.log('PASS sender FIFO / unrelated sender bypass / existing processing claims never replayed');
 } finally {await c.query('DROP TABLE IF EXISTS pg_temp.bot_ingress_inbox, pg_temp.bot_ingress_control');c.release();await pool.end();}
})().catch(e=>{console.error(e);process.exitCode=1});
