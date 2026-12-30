ALTER TABLE settings ADD COLUMN custom_tag_keywords TEXT NOT NULL DEFAULT '';
PRAGMA user_version = 17;
