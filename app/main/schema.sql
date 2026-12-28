CREATE TABLE IF NOT EXISTS aw_jobs (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('map','verify')),
  spec jsonb NOT NULL,
  fingerprint text NOT NULL,
  request_key text UNIQUE,
  status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','cancelling','succeeded','failed','cancelled')),
  created timestamptz NOT NULL DEFAULT clock_timestamp(),
  started timestamptz,
  ended timestamptz,
  summary jsonb
);
CREATE INDEX IF NOT EXISTS aw_jobs_time ON aw_jobs(created DESC);
CREATE INDEX IF NOT EXISTS aw_jobs_scheduling ON aw_jobs(created,id) WHERE ended IS NULL;
-- Existing jobs stay operator-only. An identity is pinned at admission.
ALTER TABLE aw_jobs ADD COLUMN IF NOT EXISTS workspace text;
ALTER TABLE aw_jobs ADD COLUMN IF NOT EXISTS submitted_by text;
CREATE INDEX IF NOT EXISTS aw_jobs_workspace ON aw_jobs(workspace,created DESC,id DESC) WHERE workspace IS NOT NULL;
-- A plan belongs to the job, not its request fingerprint. Older jobs have
-- no plan and retain their original Python semantics.
ALTER TABLE aw_jobs ADD COLUMN IF NOT EXISTS routing jsonb;
CREATE TABLE IF NOT EXISTS aw_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job uuid NOT NULL REFERENCES aw_jobs ON DELETE CASCADE,
  ordinal integer NOT NULL,
  phase text NOT NULL,
  first_item integer NOT NULL,
  size integer NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','leased','running','cleaning','succeeded','failed','cancelled')),
  attempts smallint NOT NULL DEFAULT 0,
  lease uuid UNIQUE,
  expires timestamptz,
  progress integer NOT NULL DEFAULT 0,
  queued_at timestamptz,
  started timestamptz,
  ended timestamptz,
  metrics jsonb NOT NULL DEFAULT '{}',
  result jsonb,
  error text,
  UNIQUE (job,ordinal)
);
CREATE INDEX IF NOT EXISTS aw_tasks_queue ON aw_tasks(queued_at) WHERE state='queued';
CREATE INDEX IF NOT EXISTS aw_tasks_deadline ON aw_tasks(expires) WHERE expires IS NOT NULL;
CREATE TABLE IF NOT EXISTS aw_attempts (
  lease uuid PRIMARY KEY,
  task uuid NOT NULL REFERENCES aw_tasks ON DELETE CASCADE,
  boot uuid NOT NULL,
  started timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended timestamptz,
  status text NOT NULL DEFAULT 'active',
  reclaimed boolean NOT NULL DEFAULT false,
  metrics jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS aw_attempt_task ON aw_attempts(task);
-- Historical attempts all ran on the original, dedicated worker. Boot UUIDs
-- identify processes, not hosts. Never sweep another host on reconnect.
ALTER TABLE aw_attempts ADD COLUMN IF NOT EXISTS worker text NOT NULL
  DEFAULT 'worker-2' CHECK (worker IN ('worker-1','worker-2'));
ALTER TABLE aw_attempts ADD COLUMN IF NOT EXISTS reclaimed_at timestamptz;
CREATE INDEX IF NOT EXISTS aw_attempt_pending_worker ON aw_attempts(worker,boot)
  WHERE NOT reclaimed;
CREATE TABLE IF NOT EXISTS aw_events (
  seq bigserial PRIMARY KEY,
  job uuid NOT NULL REFERENCES aw_jobs ON DELETE CASCADE,
  task uuid,
  event text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  data jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS aw_events_job ON aw_events(job,seq);
CREATE UNIQUE INDEX IF NOT EXISTS aw_events_review_member ON aw_events(job,event,(data->>'member'))
  WHERE event IN ('review_started','review_feedback');

-- Opt-in verification evidence. The original source, inputs, outputs, and
-- logs remain only in the job tables. This index can be disabled per record.
CREATE TABLE IF NOT EXISTS aw_memory (
  job uuid PRIMARY KEY REFERENCES aw_jobs ON DELETE CASCADE,
  project text NOT NULL,
  version text NOT NULL,
  target text NOT NULL,
  source_key text NOT NULL,
  suite_key text NOT NULL,
  input_keys text[] NOT NULL,
  case_keys text[] NOT NULL,
  evidence jsonb NOT NULL,
  verified boolean NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  remembered timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (cardinality(case_keys) BETWEEN 1 AND 16 AND cardinality(input_keys)=cardinality(case_keys))
);
CREATE INDEX IF NOT EXISTS aw_memory_priority
  ON aw_memory(project,version,target,source_key,suite_key,verified DESC,remembered DESC,job DESC) WHERE enabled;
CREATE INDEX IF NOT EXISTS aw_memory_cases ON aw_memory USING gin(case_keys) WHERE enabled;

-- The worker independently enforces its host ceiling. A revision protects
-- concurrent console edits, including the first write on a new installation.
CREATE TABLE IF NOT EXISTS aw_worker_limits (
  worker text PRIMARY KEY CHECK (worker IN ('worker-1','worker-2')),
  vm_mib integer NOT NULL CHECK (vm_mib IN (96,128,192,256)),
  budget_mib integer NOT NULL CHECK (budget_mib >= vm_mib),
  revision integer NOT NULL CHECK (revision > 0),
  updated timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Preserve historical fixed-slot installations and reproducible benchmarks.
ALTER TABLE aw_worker_limits ADD COLUMN IF NOT EXISTS adaptive boolean NOT NULL DEFAULT false;
ALTER TABLE aw_worker_limits ADD COLUMN IF NOT EXISTS learned boolean NOT NULL DEFAULT false;

-- Execution evidence and suggestions share the owning job's lifecycle.
-- Historical jobs and workers in fixed or reactive mode stay untouched.
ALTER TABLE aw_jobs ADD COLUMN IF NOT EXISTS workload jsonb;
CREATE INDEX IF NOT EXISTS aw_jobs_workload
  ON aw_jobs ((workload->>'family'),ended DESC,id DESC)
  WHERE workload IS NOT NULL AND status='succeeded';

-- Desired services outlive a console, MCP connection and controller restart.
-- An audit record is retained when its associated stateless guests are removed.
CREATE TABLE IF NOT EXISTS aw_service_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  revision integer NOT NULL DEFAULT 0,
  services jsonb NOT NULL DEFAULT '[]'
);
INSERT INTO aw_service_state(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS aw_service_events (
  seq bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  plan text UNIQUE,
  revision integer NOT NULL,
  event text NOT NULL,
  details jsonb NOT NULL
);
