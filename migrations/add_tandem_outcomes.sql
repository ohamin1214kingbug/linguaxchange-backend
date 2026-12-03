-- Tandem Phase 2 (utils/tandemOutcomes.js, owner-approved samples
-- 2026-12-03): what happened at each call, the 5-star rating each partner
-- gives, postponing, and pausing members who miss calls.
--
-- outcome: met (both opened the video call), met_other (met another way,
-- e.g. WhatsApp), missed (missed_by didn't come), not_met (nobody came,
-- nobody to blame), postponed (moved; missed_by is set when it was moved
-- less than 1 hour before, which counts like a missed call).
ALTER TABLE tandem_calls
  ADD COLUMN IF NOT EXISTS outcome TEXT CHECK (outcome IN ('met', 'met_other', 'missed', 'not_met', 'postponed')),
  ADD COLUMN IF NOT EXISTS missed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS postponed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS asked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS requester_rating SMALLINT CHECK (requester_rating BETWEEN 1 AND 5),
  ADD COLUMN IF NOT EXISTS partner_rating SMALLINT CHECK (partner_rating BETWEEN 1 AND 5),
  ADD COLUMN IF NOT EXISTS requester_comment TEXT,
  ADD COLUMN IF NOT EXISTS partner_comment TEXT,
  ADD COLUMN IF NOT EXISTS requester_answered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS partner_answered_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS tandem_calls_missed_idx ON tandem_calls (missed_by, starts_at) WHERE missed_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS tandem_calls_tandem_idx ON tandem_calls (tandem_id, starts_at DESC);

-- 2 missed calls in 30 days: no tandems for 14 days.
ALTER TABLE users ADD COLUMN IF NOT EXISTS tandem_paused_until TIMESTAMPTZ;

-- A postpone request in the tandem chat: the old time it replaces.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS postponed_from TIMESTAMPTZ;
