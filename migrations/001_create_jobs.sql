-- 001: the jobs table. Every job is one row; this table IS the queue.
-- See docs/decisions.md (D8–D10) for why it looks like this.

CREATE TABLE jobs (
  -- Unique random ID, made by Postgres. Safe to show in URLs (can't be guessed or counted).
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Which handler runs it, e.g. 'send-email'.
  type             TEXT        NOT NULL CHECK (length(type) BETWEEN 1 AND 100),

  -- The job's input data, stored as JSONB (Postgres's compact, queryable JSON).
  payload          JSONB       NOT NULL,

  -- Where the job is in its life. A CHECK constraint (not a Postgres ENUM type)
  -- keeps the list easy to change later; see D8.
  status           TEXT        NOT NULL DEFAULT 'queued'
                               CHECK (status IN ('queued', 'running', 'succeeded', 'dead')),

  -- How many tries so far, and the limit before giving up.
  attempts         INT         NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts     INT         NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 25),

  -- "Don't start me before this time." Retries push it into the future (Day 5).
  run_at           TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Lease: which worker holds the job, and until when (Days 3–4).
  locked_by        TEXT,
  lease_expires_at TIMESTAMPTZ,

  -- Outcome.
  result           JSONB,
  last_error       TEXT,

  -- Caller-supplied key so a repeated request doesn't create a second job (Day 6).
  -- UNIQUE lets the database itself refuse duplicates. Many NULLs are allowed.
  idempotency_key  TEXT        UNIQUE,

  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ
);

-- Indexes: like a book's index, they let Postgres find rows without reading the whole table.
-- A "partial" index (WHERE ...) only covers the rows that query cares about, so it stays small.

-- Workers (Day 3): "give me a queued job whose run_at has passed".
CREATE INDEX jobs_claimable_idx ON jobs (run_at) WHERE status = 'queued';

-- Reaper (Day 4): "running jobs whose lease has expired".
CREATE INDEX jobs_lease_idx ON jobs (lease_expires_at) WHERE status = 'running';

-- API (Day 2): GET /jobs?status=... lists newest first.
CREATE INDEX jobs_status_created_idx ON jobs (status, created_at DESC);
