-- Durable admission stays available while business dispatch is paused.
CREATE TABLE IF NOT EXISTS bot_ingress_control (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 paused boolean NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO bot_ingress_control(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS bot_ingress_inbox (
 id bigserial PRIMARY KEY, dedupe_key text NOT NULL UNIQUE, payload jsonb NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','completed','manual_review')),
 admitted_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, completed_at timestamptz,
 claim_token uuid, worker_id text
);
CREATE INDEX IF NOT EXISTS bot_ingress_pending ON bot_ingress_inbox(id) WHERE status='pending';
-- Processing rows are NEVER automatically replayed after worker death: effects may already exist.
