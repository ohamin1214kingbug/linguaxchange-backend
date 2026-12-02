-- One row per agreed tandem video call (utils/tandemCalls.js). A partner
-- once never came to an agreed call: they had only had a bell notification
-- (owner, 2026-12-02). The row lets the reminders go out once each, records
-- when each partner first opened the video room, and is the history Phase 2
-- builds on. "Meet again" agrees a new time, so a tandem can have many rows.
CREATE TABLE IF NOT EXISTS tandem_calls (
  id BIGSERIAL PRIMARY KEY,
  tandem_id INTEGER NOT NULL REFERENCES tandems(id) ON DELETE CASCADE,
  starts_at TIMESTAMPTZ NOT NULL,
  agreed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reminded_hour_at TIMESTAMPTZ,
  reminded_soon_at TIMESTAMPTZ,
  waiting_sent_at TIMESTAMPTZ,
  requester_joined_at TIMESTAMPTZ,
  partner_joined_at TIMESTAMPTZ,
  UNIQUE (tandem_id, starts_at)
);
CREATE INDEX IF NOT EXISTS tandem_calls_starts_idx ON tandem_calls (starts_at);
ALTER TABLE tandem_calls ENABLE ROW LEVEL SECURITY;

-- Calls already agreed and still to come get their reminders too.
INSERT INTO tandem_calls (tandem_id, starts_at)
SELECT id, agreed_time FROM tandems
WHERE status = 'accepted' AND agreed_time > now()
ON CONFLICT (tandem_id, starts_at) DO NOTHING;
