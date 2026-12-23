-- Enforce idempotent lead submissions across concurrent server instances.
-- Partial index allows multiple rows with NULL submission_id.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads (submission_id)
  WHERE submission_id IS NOT NULL;

