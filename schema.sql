-- SamHoffBudget database schema (Cloudflare D1 / SQLite)
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  pw_salt TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('expense','income')),
  icon TEXT NOT NULL DEFAULT '•',
  color TEXT NOT NULL DEFAULT '#64748b',
  sort INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS receipts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  image TEXT NOT NULL,              -- data:image/jpeg;base64,... (shrunk on the phone)
  merchant TEXT,
  receipt_date TEXT,
  total_cents INTEGER,
  items_json TEXT,                  -- [{"sk":"Chlieb","en":"Bread","amount":1.29}]
  summary_en TEXT,
  raw_ai TEXT,
  user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  category_id INTEGER REFERENCES categories(id),
  frequency TEXT NOT NULL CHECK (frequency IN ('weekly','monthly','quarterly','yearly')),
  next_due TEXT NOT NULL,           -- YYYY-MM-DD
  notes TEXT,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('expense','income')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  category_id INTEGER REFERENCES categories(id),
  date TEXT NOT NULL,               -- YYYY-MM-DD
  payee TEXT,
  note TEXT,
  user_id INTEGER REFERENCES users(id),
  receipt_id INTEGER REFERENCES receipts(id) ON DELETE SET NULL,
  bill_id INTEGER REFERENCES bills(id) ON DELETE SET NULL,
  bank_ref TEXT,                    -- unique id of the bank transaction (imported or matched)
  bank_account TEXT,                -- IBAN the bank transaction came from
  needs_review INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_bank_ref ON transactions(bank_ref);
CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_tx_cat ON transactions(category_id);

-- Monthly limit per expense category (applies to every month)
CREATE TABLE IF NOT EXISTS budgets (
  category_id INTEGER PRIMARY KEY REFERENCES categories(id) ON DELETE CASCADE,
  limit_cents INTEGER NOT NULL
);

-- Bank connections through Enable Banking (read-only)
CREATE TABLE IF NOT EXISTS bank_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL UNIQUE,
  aspsp_name TEXT NOT NULL,
  aspsp_country TEXT NOT NULL,
  valid_until TEXT,                 -- consent end; reconnect after this
  status TEXT NOT NULL DEFAULT 'active',
  last_error TEXT,
  user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS bank_accounts (
  uid TEXT PRIMARY KEY,
  connection_id INTEGER NOT NULL REFERENCES bank_connections(id) ON DELETE CASCADE,
  iban TEXT,
  name TEXT,
  currency TEXT,
  last_synced TEXT,
  synced_until TEXT                 -- latest booking date imported
);
CREATE TABLE IF NOT EXISTS bank_pending (
  state TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  aspsp_name TEXT NOT NULL,
  aspsp_country TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Starter categories (fixed ids, so running this again adds nothing twice)
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (1,'Groceries','expense','🛒','#16a34a',1);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (2,'Eating out','expense','🍽️','#ea580c',2);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (3,'Housing & rent','expense','🏠','#7c3aed',3);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (4,'Utilities','expense','💡','#0891b2',4);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (5,'Transport & fuel','expense','🚗','#2563eb',5);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (6,'Health & pharmacy','expense','💊','#dc2626',6);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (7,'Household','expense','🧺','#ca8a04',7);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (8,'Clothing','expense','👕','#db2777',8);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (9,'Entertainment','expense','🎬','#9333ea',9);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (10,'Subscriptions','expense','🔁','#4f46e5',10);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (11,'Travel','expense','✈️','#0d9488',11);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (12,'Gifts','expense','🎁','#e11d48',12);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (13,'Other','expense','•','#64748b',13);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (14,'Salary','income','💼','#15803d',20);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (15,'Teaching & invoices','income','🧾','#0f766e',21);
INSERT OR IGNORE INTO categories (id, name, kind, icon, color, sort) VALUES (16,'Other income','income','➕','#475569',22);
