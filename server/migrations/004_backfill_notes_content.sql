-- Backfill `content` from `body` for notes missed by 003_notes_content.sql
-- (which erroneously used WHERE content IS NOT NULL).
UPDATE notes SET content = body WHERE content IS NULL;

