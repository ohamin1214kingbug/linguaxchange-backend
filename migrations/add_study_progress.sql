-- The dashboard's Progress tab (routes/progress.js; owner-approved sample
-- 2026-12-04). Level checks finished on a guide page, and what a member
-- ticked or practised in each guide.
CREATE TABLE IF NOT EXISTS level_checks (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  language_code TEXT NOT NULL,
  level TEXT NOT NULL,
  correct SMALLINT NOT NULL,
  total SMALLINT NOT NULL,
  -- {"A1": [3, 3], "A2": [2, 3], ...}: right answers and questions per level
  per_level JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- [{"level": "B1", "prompt": "...", "given": "...", "right": "..."}]
  missed JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS level_checks_user_idx ON level_checks (user_id, created_at DESC);
ALTER TABLE level_checks ENABLE ROW LEVEL SECURITY;

-- {"ES": {"A2": {"can": [0, 2], "practice": {"1": [2, 3]}}}}: can-do items
-- ticked, and the practice score per grammar topic (topic index in the guide).
ALTER TABLE users ADD COLUMN IF NOT EXISTS study_progress JSONB NOT NULL DEFAULT '{}'::jsonb;
