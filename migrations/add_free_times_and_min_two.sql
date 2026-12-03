-- "When are you usually free?" and the minimum of 2 students (owner-approved
-- sample, 2026-12-04; utils/freeTimes.js, utils/minTwo.js).
-- free_times: keys like '1-evening' (weekday 0 = Monday, part of the day) in
-- the member's own users.timezone. Only the member and the server read it;
-- teachers see counts, never names.
ALTER TABLE users ADD COLUMN IF NOT EXISTS free_times TEXT[] NOT NULL DEFAULT '{}';
-- Classes posted with "call it off if fewer than 2 students have joined 24
-- hours before". Existing classes stay false.
ALTER TABLE classes ADD COLUMN IF NOT EXISTS min_two BOOLEAN NOT NULL DEFAULT false;
-- When the 24-hours-before check ran for a session (so it runs once), and
-- whether it called the session off (the first-class bonus is kept then:
-- the teacher did nothing wrong).
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS min_checked_at TIMESTAMPTZ;
ALTER TABLE class_sessions ADD COLUMN IF NOT EXISTS called_off_for_min BOOLEAN NOT NULL DEFAULT false;
