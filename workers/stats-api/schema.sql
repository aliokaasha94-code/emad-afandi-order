CREATE TABLE IF NOT EXISTS order_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  log_uuid TEXT UNIQUE NOT NULL,
  order_number TEXT NOT NULL,
  customer_name TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'preparing',
  created_at TEXT NOT NULL,
  ready_at TEXT,
  done_at TEXT,
  prep_seconds INTEGER,
  pickup_seconds INTEGER,
  call_count INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_order_logs_created_at ON order_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_logs_uuid ON order_logs (log_uuid);
CREATE INDEX IF NOT EXISTS idx_order_logs_order_created ON order_logs (order_number, created_at DESC);
