'use strict';

const crypto = require('crypto');
const { sendOperationalAlert } = require('../lib/telegram-notifier');
const { logError } = require('../lib/observability');

const MAX_ATTEMPTS = 10;
const LEASE_MINUTES = 5;
const STUCK_MINUTES = 2;
const MONITOR_INTERVAL_MS = 30000;

async function monitorWebhookWorker({ pg, alert = sendOperationalAlert, state, now = Date.now() }) {
  state.heartbeatAt = now;
  const result = await pg.query(
    `SELECT count(*)::integer AS count FROM midtrans_webhooks
     WHERE lifecycle_status='received' AND attempts=0
       AND created_at < now() - interval '${STUCK_MINUTES} minutes'`
  );
  const count = Number(result.rows[0]?.count || 0);
  if (count > 0 && !state.stuckAlertActive) {
    state.stuckAlertActive = true;
    await alert(`Midtrans webhook worker: ${count} event received belum diproses selama >${STUCK_MINUTES} menit.`);
  } else if (count === 0) {
    state.stuckAlertActive = false;
  }
  return { count, heartbeatAt: state.heartbeatAt };
}

function verifySignature(notification, serverKey) {
  const input = String(notification?.order_id || '') + String(notification?.status_code || '') +
    String(notification?.gross_amount || '') + String(serverKey || '');
  const expected = crypto.createHash('sha512').update(input).digest();
  const actual = Buffer.from(String(notification?.signature_key || ''), 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function eventKey(notification) {
  const fields = ['order_id', 'transaction_id', 'transaction_status', 'status_code', 'gross_amount', 'settlement_time'];
  return crypto.createHash('sha256').update(fields.map(key => String(notification[key] || '')).join('|')).digest('hex');
}

async function persistWebhook(pg, notification) {
  const result = await pg.query(
    `INSERT INTO midtrans_webhooks
      (order_id, transaction_id, transaction_status, payment_type, gross_amount,
       settlement_time, processed, webhook_data, event_key, lifecycle_status, attempts, next_attempt_at)
     VALUES ($1,$2,$3,$4,$5,$6,false,$7,$8,'received',0,now())
     ON CONFLICT (event_key) DO NOTHING RETURNING id`,
    [notification.order_id, notification.transaction_id || null, notification.transaction_status,
      notification.payment_type || null, Number(notification.gross_amount || 0),
      notification.settlement_time ? new Date(notification.settlement_time) : null,
      JSON.stringify(notification), eventKey(notification)]
  );
  return { inserted: result.rowCount === 1, id: result.rows[0]?.id || null };
}

function createWebhookHandler({ pg, serverKey, wake, ready = () => true }) {
  return async (req, res) => {
    const notification = req.body || {};
    if (!verifySignature(notification, serverKey)) return res.status(400).json({ status: 'error', message: 'Invalid signature' });
    if (!pg || !ready()) return res.status(503).json({ status: 'error', message: 'Webhook persistence unavailable' });
    try {
      const saved = await persistWebhook(pg, notification);
      if (saved.inserted && wake) Promise.resolve(wake()).catch(() => {});
      return res.status(200).json({ status: 'ok', duplicate: !saved.inserted });
    } catch (error) {
      logError(error, { event: 'midtrans.webhook_persist', provider: 'midtrans', orderId: notification.order_id });
      return res.status(503).json({ status: 'error', message: 'Webhook persistence failed' });
    }
  };
}

function eventData(row) {
  return { webhookId: row.id, eventKey: row.event_key, orderId: row.order_id,
    transactionId: row.transaction_id, transactionStatus: row.transaction_status,
    paymentType: row.payment_type, settlementTime: row.settlement_time, gross_amount: row.gross_amount,
    notification: row.webhook_data, authenticated: true };
}

async function processNextWebhook({ pg, dispatch }) {
  const client = await pg.getClient();
  let row;
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT * FROM midtrans_webhooks
       WHERE (lifecycle_status IN ('received','failed') AND attempts < $1 AND next_attempt_at <= now())
          OR (lifecycle_status='processing' AND attempts < $1 AND locked_at < now() - interval '${LEASE_MINUTES} minutes')
       ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1`, [MAX_ATTEMPTS]
    );
    row = result.rows[0];
    if (!row) { await client.query('COMMIT'); return false; }
    await client.query(
      `UPDATE midtrans_webhooks SET lifecycle_status='processing', attempts=attempts+1,
       locked_at=now(), last_error=NULL WHERE id=$1`, [row.id]);
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }

  try {
    const data = eventData(row);
    if (typeof dispatch !== 'function') throw new Error('Webhook business dispatcher is required');
    const outcome = await dispatch(data, row);
    if (!outcome?.external && !outcome?.ignored && ['settlement', 'capture'].includes(row.transaction_status)) {
      const proof = await pg.query(`SELECT 1 FROM business_orders o
        LEFT JOIN order_fulfillments f ON f.order_id=o.order_id
        WHERE (o.order_id=$1 OR o.provider_order_id=$1 OR EXISTS (
          SELECT 1 FROM static_payment_orders s WHERE s.order_id=o.order_id AND s.settlement_event_key=$2))
          AND (o.status IN ('completed','manual_review') OR
            (f.status IN ('delivery_pending','completed') AND EXISTS (
              SELECT 1 FROM delivery_outbox d WHERE d.order_id=o.order_id)) OR EXISTS (
              SELECT 1 FROM transaksi t WHERE t.meta->>'orderId'=o.order_id AND t.status='completed'))
        UNION ALL SELECT 1 FROM transaksi t WHERE t.status='completed'
          AND (t.meta->>'orderId'=$1 OR t.meta->>'midtransOrderId'=$1 OR t.ref_id='DEP-MIDTRANS-'||$1) LIMIT 1`,
      [row.order_id, row.event_key]);
      if (!proof.rows[0]) throw new Error('Paid event lacks durable fulfillment or manual-review evidence');
    }
    await pg.query(`UPDATE midtrans_webhooks SET lifecycle_status='completed', processed=true,
      processed_at=now(), locked_at=NULL, last_error=NULL WHERE id=$1 AND lifecycle_status='processing'`, [row.id]);
    return true;
  } catch (error) {
    logError(error, { event: 'midtrans.fulfillment', provider: 'midtrans', orderId: row.order_id, attempts: Number(row.attempts || 0) + 1 });
    await pg.query(`UPDATE midtrans_webhooks SET lifecycle_status='failed', processed=false, locked_at=NULL,
      last_error=$2, next_attempt_at=now() + LEAST(interval '1 hour', interval '5 seconds' * power(2, attempts))
      WHERE id=$1 AND lifecycle_status='processing'`, [row.id, String(error.message || error).slice(0, 4000)]);
    throw error;
  }
}

function matchPendingOrder(orders, webhook, now = Date.now(), windowMs = 24 * 60 * 60 * 1000) {
  const entries = Object.entries(orders || {}).filter(([, order]) => order && ['MIDTRANS', 'MIDTRANS-ZOOM'].includes(order.metode));
  const exact = entries.filter(([, order]) =>
    (order.midtransOrderId && order.midtransOrderId === webhook.orderId) ||
    (order.midtransTransactionId && order.midtransTransactionId === webhook.transactionId));
  if (exact.length === 1) return { sender: exact[0][0], order: exact[0][1], matchedBy: 'correlation' };
  if (exact.length > 1) return { ambiguous: true };
  const amount = Number(webhook.gross_amount);
  const candidates = entries.filter(([, order]) => Math.abs(Number(order.totalAmount) - amount) < 1 &&
    now - Number(order.createdAt || order.startedAt || 0) <= windowMs && now >= Number(order.createdAt || order.startedAt || 0));
  if (candidates.length !== 1) return candidates.length > 1 ? { ambiguous: true } : null;
  return { sender: candidates[0][0], order: candidates[0][1], matchedBy: 'amount_time' };
}

async function ensureWebhookSchema(pg) {
  await pg.query(`ALTER TABLE midtrans_webhooks ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ;
    ALTER TABLE midtrans_webhooks ADD COLUMN IF NOT EXISTS last_error TEXT;
    ALTER TABLE midtrans_webhooks ADD COLUMN IF NOT EXISTS event_key TEXT;
    ALTER TABLE midtrans_webhooks ADD COLUMN IF NOT EXISTS lifecycle_status TEXT NOT NULL DEFAULT 'received';
    ALTER TABLE midtrans_webhooks ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE midtrans_webhooks ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now();
    ALTER TABLE midtrans_webhooks ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;
    -- Legacy rows predate the durable worker. Never replay them during migration:
    -- their business side effects may already have completed even when processed=false.
    UPDATE midtrans_webhooks SET lifecycle_status='completed', processed=true,
      processed_at=COALESCE(processed_at, created_at, now()), last_error=NULL
      WHERE event_key IS NULL;
    UPDATE midtrans_webhooks SET event_key=md5(concat_ws('|',order_id,transaction_id,
      transaction_status,gross_amount::text,settlement_time::text,id::text)) WHERE event_key IS NULL;
    DELETE FROM midtrans_webhooks a USING midtrans_webhooks b
      WHERE a.event_key=b.event_key AND a.id>b.id;
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_midtrans_webhooks_event_key ON midtrans_webhooks(event_key);
    CREATE INDEX IF NOT EXISTS idx_midtrans_webhooks_worker ON midtrans_webhooks(lifecycle_status,next_attempt_at,id);`);
}

function startWebhookWorker(options, intervalMs = 500) {
  let stopped = false; let timer; let monitorTimer; let active;
  const monitorState = { heartbeatAt: null, stuckAlertActive: false };
  const run = async () => {
    if (stopped) return;
    try { while (!stopped) { active = processNextWebhook(options); if (!await active) break; } } catch (error) { console.error('[Webhook worker]', error.message); }
    finally { active = null; }
    if (!stopped) timer = setTimeout(run, intervalMs);
  };
  const monitor = async () => {
    if (stopped) return;
    try { await monitorWebhookWorker({ ...options, state: monitorState }); }
    catch (error) { console.error('[Webhook worker monitor]', error.message); }
    if (!stopped) monitorTimer = setTimeout(monitor, MONITOR_INTERVAL_MS);
  };
  ensureWebhookSchema(options.pg).then(() => { run(); monitor(); })
    .catch(error => console.error('[Webhook worker] schema migration failed:', error.message));
  return async () => { stopped = true; clearTimeout(timer); clearTimeout(monitorTimer); await active; };
}

module.exports = { createWebhookHandler, ensureWebhookSchema, eventKey, matchPendingOrder, persistWebhook,
  monitorWebhookWorker, processNextWebhook, startWebhookWorker, verifySignature };
