CREATE TABLE product_qris_stock_reservations (
 order_id text PRIMARY KEY REFERENCES business_orders(order_id),
 product_id text NOT NULL REFERENCES produk(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
 quantity integer NOT NULL CHECK(quantity>0),
 items jsonb NOT NULL CHECK(jsonb_typeof(items)='array'),
 status text NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','consumed','released')),
 expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(), CHECK(jsonb_array_length(items)=quantity)
);
CREATE INDEX product_qris_reservation_expiry ON product_qris_stock_reservations(expires_at) WHERE status='reserved';

