-- 002: error history. One row per failed try, so you can see everything that
-- went wrong with a job, not just the last error. See docs/decisions.md (D23).

CREATE TABLE job_errors (
  -- An ever-increasing number made by Postgres; also gives a stable order.
  id         BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

  -- Which job failed. ON DELETE CASCADE: if a job is ever deleted, its history goes with it.
  job_id     UUID        NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,

  -- Which try failed (1, 2, 3...), what went wrong, and which worker was running it.
  attempt    INT         NOT NULL CHECK (attempt >= 1),
  error      TEXT        NOT NULL,
  worker_id  TEXT,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- "All errors for this job, in order": the only way we read this table.
CREATE INDEX job_errors_job_idx ON job_errors (job_id, id);
