ALTER TABLE tickets ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS external_ticket_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS tickets_source_external_id_unique ON tickets (source, external_ticket_id);
ALTER TABLE ticket_notes ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE ticket_notes ADD COLUMN IF NOT EXISTS external_event_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ticket_notes_source_external_event_unique ON ticket_notes (source, external_event_id);
