-- First-class bonus (utils/firstClassBonus.js; owner, 2026-12-03, option
-- A): a member who posts their first class within 7 days of joining gets
-- +1 banana straight away; if that class is cancelled before it ever takes
-- place, the banana is taken back. Once per member.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS first_class_bonus_class_id INTEGER REFERENCES classes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS first_class_bonus_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS first_class_bonus_revoked_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS users_first_class_bonus_idx ON users (first_class_bonus_class_id)
  WHERE first_class_bonus_class_id IS NOT NULL AND first_class_bonus_revoked_at IS NULL;
