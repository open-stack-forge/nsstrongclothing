-- NS Strong customer accounts (Cloudflare D1). No passwords are stored.
-- Apply with: npx wrangler d1 execute nsstrong-accounts --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS customers (
  email TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE TABLE IF NOT EXISTS login_tokens (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_login_tokens_email ON login_tokens (email);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_email ON sessions (email);

CREATE TABLE IF NOT EXISTS orders (
  session_id TEXT PRIMARY KEY,
  order_ref TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'cad',
  subtotal_cents INTEGER,
  shipping_cents INTEGER,
  tax_cents INTEGER,
  total_cents INTEGER,
  items_json TEXT NOT NULL,
  shipping_status TEXT NOT NULL DEFAULT 'processing',
  preorder INTEGER NOT NULL DEFAULT 0,
  printful_id TEXT,
  tracking_url TEXT,
  tracking_number TEXT,
  carrier TEXT,
  is_test INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_orders_email ON orders (email, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_ref ON orders (order_ref);
CREATE INDEX IF NOT EXISTS idx_orders_printful ON orders (printful_id);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
