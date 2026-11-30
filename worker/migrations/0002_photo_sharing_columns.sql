-- Add fields used by the private photo-sharing Worker to the existing schema.
-- Backfill photo metadata from the existing column names before the Worker uses
-- the normalized names. Existing albums and photo objects are not deleted.
ALTER TABLE albums ADD COLUMN password_salt TEXT NOT NULL DEFAULT '';
ALTER TABLE albums ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
UPDATE albums SET updated_at = created_at WHERE updated_at = '';

ALTER TABLE photos ADD COLUMN original_filename TEXT NOT NULL DEFAULT '';
UPDATE photos SET original_filename = filename WHERE original_filename = '';
ALTER TABLE photos ADD COLUMN byte_size INTEGER NOT NULL DEFAULT 0;
UPDATE photos SET byte_size = file_size WHERE byte_size = 0;
ALTER TABLE photos ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
UPDATE photos SET created_at = uploaded_at WHERE created_at = '';

