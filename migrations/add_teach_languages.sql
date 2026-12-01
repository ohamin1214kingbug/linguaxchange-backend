-- Up to 3 teaching languages, each with its own level (owner, 2026-12-01;
-- utils/profileFields.js cleanTeaching). teach_language / teach_level stay
-- as the main one (the first in the list), so everything that only knows
-- one language keeps working. Existing members get their current language.
ALTER TABLE users ADD COLUMN IF NOT EXISTS teach_languages TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN IF NOT EXISTS teach_levels JSONB NOT NULL DEFAULT '{}'::jsonb;
UPDATE users
   SET teach_languages = ARRAY[teach_language],
       teach_levels = jsonb_build_object(teach_language, COALESCE(NULLIF(teach_level, ''), 'Native'))
 WHERE COALESCE(teach_language, '') <> '' AND teach_languages = '{}';
