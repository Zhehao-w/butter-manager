-- NULL tag_id remembers a dismissed folder label even if it never existed in the library.
CREATE TABLE folder_tag_state (
    game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    name_key TEXT NOT NULL,
    tag_id TEXT REFERENCES library_tags(id) ON DELETE SET NULL,
    PRIMARY KEY(game_id, name_key)
);
CREATE INDEX folder_tag_by_tag ON folder_tag_state(tag_id);
PRAGMA user_version = 16;
