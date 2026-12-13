-- 003: a table used only by the demo handler `send-receipt` (src/examples/handlers.ts).
-- It stands in for an outside effect, like an email provider, so the crash demo
-- can show that a job which runs twice still sends ONE receipt. See D26.

CREATE TABLE demo_receipts (
  -- One receipt per job, enforced by the database: this is what makes
  -- `send-receipt` safe to run twice.
  job_id  UUID        PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
  email   TEXT        NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
