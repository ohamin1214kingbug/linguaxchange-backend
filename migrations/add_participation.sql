-- Participation plans 2 and 3 (owner-approved samples, 2026-12-03).
-- Plan 2 (utils/firstJoinBonus.js): +1 banana once a member attends their
-- first class or tandem call within 7 days of joining. Once per member.
ALTER TABLE users ADD COLUMN IF NOT EXISTS first_join_bonus_at TIMESTAMPTZ;
-- Plan 3 (utils/weeklyDigest.js): the Monday email "Your week on
-- GongbuLeng"; when it last went, so each member gets one a week.
ALTER TABLE users ADD COLUMN IF NOT EXISTS weekly_digest_sent_at TIMESTAMPTZ;
