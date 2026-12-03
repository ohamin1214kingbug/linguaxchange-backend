-- The one "verify your phone" reminder (utils/phoneReminder.js): when it
-- went, so nobody gets it twice.
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_reminder_sent_at TIMESTAMPTZ;
