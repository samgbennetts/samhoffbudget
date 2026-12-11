-- Only for a database created BEFORE the bank feature (already applied to yours).
ALTER TABLE transactions ADD COLUMN bank_ref TEXT;
ALTER TABLE transactions ADD COLUMN bank_account TEXT;
ALTER TABLE transactions ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_bank_ref ON transactions(bank_ref);
-- then run schema.sql again to add the bank_* tables
