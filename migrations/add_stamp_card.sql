-- Banana stamp card (owner, 2026-11-30; utils/streak.js): every class taught
-- to at least one student or attended adds a stamp, 3 stamps pay 1 banana.
-- Stamps are counted from class history since launch; these only record how
-- many stamp bananas were already paid, and when the last one was.
ALTER TABLE users ADD COLUMN IF NOT EXISTS stamp_bananas INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS stamp_awarded_at TIMESTAMPTZ;
