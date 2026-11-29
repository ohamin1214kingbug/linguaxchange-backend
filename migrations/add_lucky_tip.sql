-- Lucky tip (owner, 2026-11-30; utils/luckyTip.js): the daily tip rarely
-- comes with a free banana. tip_roll_day stops more than one roll a day,
-- lucky_pending_until holds an unclaimed win for 24 hours, lucky_banana_at
-- enforces at most one every 60 days.
ALTER TABLE users ADD COLUMN IF NOT EXISTS tip_roll_day DATE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS lucky_banana_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS lucky_pending_until TIMESTAMPTZ;
