ALTER TABLE ticket_notes ADD COLUMN IF NOT EXISTS author_agent_id TEXT;
ALTER TABLE ticket_notes ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ticket_notes_ticket_idempotency_unique
    ON ticket_notes (ticket_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ticket_notes_idempotency_idx
    ON ticket_notes (idempotency_key) WHERE idempotency_key IS NOT NULL;
