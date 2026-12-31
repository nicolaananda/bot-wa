const {createHash,randomUUID}=require('node:crypto');
// Durable dedupe and per-sender claims are independent of legacy global pause.
class DurableIngress {
 constructor(pool,{workerId=String(process.pid)}={}){this.pool=pool;this.workerId=workerId;this.active=new Set();this.stopping=false;}
 async admit(payload){if(!payload?.event||payload.event==='message'){const Adapter=require('./gowa-adapter');const p=payload?.event&&payload?.payload?payload.payload:payload;const content=Adapter.prototype._buildMessageContent.call(Adapter.prototype,p?.message||p||{});if(Object.keys(content).length===0)return null;}const p=payload?.payload||payload?.data||payload;const m=p?.message||p;const id=p?.id||p?.message_id||p?.messageId||m?.id||m?.message_id||m?.messageId;const identity=id?[payload?.device_id||payload?.deviceId||p?.device_id||p?.deviceId||'',payload?.event||payload?.type||'message',p?.chat_id||p?.chatId||m?.chat_id||'',String(id)]:payload;const key=createHash('sha256').update(JSON.stringify(identity)).digest('hex');const r=await this.pool.query(`INSERT INTO bot_ingress_inbox(dedupe_key,payload) VALUES($1,$2::jsonb) ON CONFLICT(dedupe_key) DO NOTHING RETURNING id`,[key,JSON.stringify(payload)]);return r.rows[0]?.id||null;}
 async recoverDeadWorkers(){
  const workers=await this.pool.query("SELECT DISTINCT worker_id FROM bot_ingress_inbox WHERE status='processing' AND worker_id IS NOT NULL");
  let recovered=0;
  for(const {worker_id} of workers.rows){
    if(!/^\d+$/.test(worker_id)||Number(worker_id)<1)continue;
    try{process.kill(Number(worker_id),0);continue}catch(error){if(error.code!=='ESRCH')continue}
    // Never replay interrupted purchases: financial effects may already exist.
    const result=await this.pool.query("UPDATE bot_ingress_inbox SET status='manual_review',completed_at=now() WHERE status='processing' AND worker_id=$1 RETURNING id",[worker_id]);
    recovered+=result.rowCount;
  }
  if(recovered)console.warn('[INGRESS] Dead-worker claims quarantined; sender queues released:',recovered);
  return recovered;
 }
 async claim(){if(this.stopping)return null;if(!this.recoveryAt||Date.now()-this.recoveryAt>60000){await this.recoverDeadWorkers();this.recoveryAt=Date.now()}const c=await this.pool.connect();try{await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('bot_ingress_claim'))");if(this.stopping){await c.query('COMMIT');return null;}const token=randomUUID();const r=await c.query(`UPDATE bot_ingress_inbox SET status='processing',started_at=now(),claim_token=$1,worker_id=$2 WHERE id=(SELECT candidate.id FROM bot_ingress_inbox candidate WHERE candidate.status='pending' AND NOT EXISTS (SELECT 1 FROM bot_ingress_inbox earlier WHERE earlier.id<candidate.id AND earlier.status IN ('pending','processing') AND COALESCE(earlier.payload->'payload'->>'from',earlier.payload->'data'->>'from',earlier.payload->>'from',earlier.payload->'payload'->>'chat_id',earlier.payload->>'chat_id','unknown')=COALESCE(candidate.payload->'payload'->>'from',candidate.payload->'data'->>'from',candidate.payload->>'from',candidate.payload->'payload'->>'chat_id',candidate.payload->>'chat_id','unknown')) ORDER BY candidate.id LIMIT 1 FOR UPDATE OF candidate SKIP LOCKED) RETURNING id,payload,claim_token`,[token,this.workerId]);await c.query('COMMIT');return r.rows[0]||null;}catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}}
 async dispatchOne(handler){const task=(async()=>{const row=await this.claim();if(!row)return false;try{await handler(row.payload);await this.finish(row,'completed');}catch(e){await this.finish(row,'manual_review');throw e}return true;})();this.active.add(task);try{return await task}finally{this.active.delete(task)}}
 async finish(row,status){const r=await this.pool.query(`UPDATE bot_ingress_inbox SET status=$1,completed_at=now() WHERE id=$2 AND claim_token=$3 AND status='processing'`,[status,row.id,row.claim_token]);if(r.rowCount!==1)throw Error('Ingress completion ownership lost');}
 async drain(){this.stopping=true;await Promise.allSettled([...this.active]);const r=await this.pool.query("SELECT count(*)::int n FROM bot_ingress_inbox WHERE status='processing'");if(r.rows[0].n!==0)throw Error('Ingress processing claims remain; manual reconciliation required');}
}
module.exports={DurableIngress};
