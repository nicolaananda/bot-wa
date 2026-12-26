// Product QRIS reservations are separate from saldo's completed-sale reservations.
const { pool } = require('../config/postgres');
const { transaction } = require('./p0-store');
const schema = `CREATE TABLE IF NOT EXISTS product_qris_stock_reservations (
 order_id text PRIMARY KEY, product_id text NOT NULL, quantity integer NOT NULL CHECK(quantity>0),
 items jsonb NOT NULL CHECK(jsonb_typeof(items)='array'),
 status text NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','consumed','released')),
 expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), CHECK(jsonb_array_length(items)=quantity)
)`;
function validate({orderId,productId,quantity}) {
 if(!orderId || !productId || !Number.isSafeInteger(quantity) || quantity<1) throw new TypeError('invalid reservation');
}
async function reserveOnClient(input, c) {
 validate(input);
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('static-qris-settlement',0))");
 const {orderId,productId,quantity}=input;
 const order=(await c.query('SELECT * FROM business_orders WHERE order_id=$1 FOR UPDATE',[orderId])).rows[0];
 const payment=(await c.query('SELECT * FROM static_payment_orders WHERE order_id=$1 FOR UPDATE',[orderId])).rows[0];
 if(order?.status!=='awaiting_payment' || payment?.status!=='awaiting_payment' || new Date(payment.expires_at)<=new Date()) throw new Error('payment not reservable');
 const prior=(await c.query('SELECT * FROM product_qris_stock_reservations WHERE order_id=$1',[orderId])).rows[0];
 if(prior){if(prior.product_id!==productId || prior.quantity!==quantity || prior.status!=='reserved') throw new Error('reservation identity conflict');return prior.items;}
 const p=(await c.query('SELECT data FROM produk WHERE id=$1 FOR UPDATE',[productId])).rows[0];
 const stock=p?.data?.stok;
 if(!Array.isArray(stock) || stock.length<quantity) throw new Error('insufficient stock');
 const items=stock.slice(0,quantity), remaining=stock.slice(quantity);
 await c.query(`UPDATE produk SET data=jsonb_set(data,'{stok}',$2::jsonb),stock=$3 WHERE id=$1`,[productId,JSON.stringify(remaining),remaining.length]);
 await c.query(`INSERT INTO product_qris_stock_reservations(order_id,product_id,quantity,items,expires_at) VALUES($1,$2,$3,$4::jsonb,$5)`,[orderId,productId,quantity,JSON.stringify(items),payment.expires_at]);
 return items;
}
async function reserve(input,db=pool){return transaction(c=>reserveOnClient(input,c),db);}
async function consume(input,db=pool){
 validate(input);
 return transaction(async c=>{
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('static-qris-settlement',0))");
 const {orderId,productId,quantity}=input;
 const o=(await c.query('SELECT status FROM business_orders WHERE order_id=$1 FOR UPDATE',[orderId])).rows[0];
 const s=(await c.query('SELECT status FROM static_payment_orders WHERE order_id=$1 FOR UPDATE',[orderId])).rows[0];
 const r=(await c.query('SELECT * FROM product_qris_stock_reservations WHERE order_id=$1 FOR UPDATE',[orderId])).rows[0];
 if(!r) return null; // Legacy orders must not capture current inventory here.
 if(r.product_id!==productId || r.quantity!==quantity || r.status==='released' || s?.status!=='settled' || !['pending','processing','delivery_pending','completed'].includes(o?.status)) throw new Error('reservation requires manual review');
 if(r.status==='consumed') return r.items;
 await c.query(`UPDATE produk SET data=jsonb_set(data,'{terjual}',to_jsonb(COALESCE((data->>'terjual')::integer,0)+$2::integer)) WHERE id=$1`,[productId,quantity]);
 await c.query(`UPDATE product_qris_stock_reservations SET status='consumed',updated_at=now() WHERE order_id=$1`,[orderId]);
 return r.items;
 },db);
}
async function releaseOnClient(orderId,state,c) {
 if(!['expired','cancelled'].includes(state)) throw new TypeError('invalid release state');
 await c.query("SELECT pg_advisory_xact_lock(hashtextextended('static-qris-settlement',0))");
 const o=(await c.query('SELECT status FROM business_orders WHERE order_id=$1 FOR UPDATE',[orderId])).rows[0];
 const s=(await c.query('SELECT *,expires_at<=now() AS overdue FROM static_payment_orders WHERE order_id=$1 FOR UPDATE',[orderId])).rows[0];
 const r=(await c.query('SELECT * FROM product_qris_stock_reservations WHERE order_id=$1 FOR UPDATE',[orderId])).rows[0];
 if(!r) return null;
 if(r.status==='released') return true;
 if(r.status!=='reserved' || !['awaiting_payment','cancelled','expired'].includes(o?.status) || s?.status==='settled' || (state==='expired' && !s?.overdue)) return false;
 // An authenticated settlement already waiting for processing must not lose its stock.
 const evidence=await c.query(`SELECT 1 FROM midtrans_webhooks WHERE gross_amount=(SELECT amount FROM static_payment_orders WHERE order_id=$1) AND transaction_status='settlement' AND created_at >= (SELECT created_at FROM business_orders WHERE order_id=$1) LIMIT 1`,[orderId]);
 if(evidence.rows.length) {
   await c.query(`UPDATE business_orders SET status='manual_review' WHERE order_id=$1`,[orderId]);
   await c.query(`UPDATE static_payment_orders SET status='manual_review' WHERE order_id=$1 AND status<>'settled'`,[orderId]);
   return false;
 }
 const p=(await c.query('SELECT data FROM produk WHERE id=$1 FOR UPDATE',[r.product_id])).rows[0];
 if(!p) throw new Error('reserved product missing');
 const remaining=[...r.items,...(p.data.stok||[])];
 await c.query(`UPDATE produk SET data=jsonb_set(data,'{stok}',$2::jsonb),stock=$3 WHERE id=$1`,[r.product_id,JSON.stringify(remaining),remaining.length]);
 await c.query(`UPDATE product_qris_stock_reservations SET status='released',updated_at=now() WHERE order_id=$1`,[orderId]);
 await c.query(`UPDATE business_orders SET status=$2 WHERE order_id=$1`,[orderId,state]);
 await c.query(`UPDATE static_payment_orders SET status=$2 WHERE order_id=$1 AND status<>'settled'`,[orderId,state]);
 await c.query(`UPDATE kv_store SET value=value-$1,updated_at=now() WHERE key='order' AND value->$1->>'orderId'=$2`,[(await c.query('SELECT user_id FROM business_orders WHERE order_id=$1',[orderId])).rows[0].user_id,orderId]);
 return true;
}
async function release(orderId,state,db=pool){return transaction(c=>releaseOnClient(orderId,state,c),db);}
async function sweep(db=pool){
 const rows=await db.query(`SELECT r.order_id FROM product_qris_stock_reservations r JOIN business_orders b ON b.order_id=r.order_id WHERE r.status='reserved' AND r.expires_at<=now() AND b.status IN ('awaiting_payment','expired','cancelled') ORDER BY r.expires_at LIMIT 100`);
 for(const row of rows.rows) await release(row.order_id,'expired',db);
 return rows.rowCount;
}
function startSweeper(db=pool,onError=console.error,onSweep=async()=>{}) {
 let running=false;
 const tick=async()=>{if(running)return;running=true;try{await sweep(db);await onSweep();}catch(e){onError('[reservation] expiry failed',e.message);}finally{running=false;}};
 const timer=setInterval(tick,15000);timer.unref();
 return tick().then(()=>()=>clearInterval(timer));
}
module.exports={schema,reserveOnClient,reserve,consume,releaseOnClient,release,sweep,startSweeper};
