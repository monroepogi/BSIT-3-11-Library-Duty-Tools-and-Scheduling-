-- VITS Core PostgreSQL Schema (Phase 9–10)
-- Enforces UTC timestamptz storage, monotonic change_seq sync ledger,
-- UNIQUE(student_id, qr_nonce) deduplication, physical-delete prevention on Module 5,
-- and Deny-All RLS on every public table (clients never talk to Supabase directly).

-- Safe cleanup of conflicting prototype schema (no-op once canonical VITS tables exist)
DO $$
BEGIN
  DROP FUNCTION IF EXISTS public.clock_in_student CASCADE;
  DROP FUNCTION IF EXISTS public.clock_out_student CASCADE;

  DROP TABLE IF EXISTS public.attendance_logs CASCADE;
  DROP TABLE IF EXISTS public.duty_requests CASCADE;
  DROP TABLE IF EXISTS public.visitor_entries CASCADE;
  DROP TABLE IF EXISTS public.section_memberships CASCADE;
  DROP TABLE IF EXISTS public.library_sections CASCADE;
  DROP TABLE IF EXISTS public.profiles CASCADE;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'shifts'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'shifts' AND column_name = 'semester_id'
  ) THEN
    DROP TABLE public.shifts CASCADE;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'tasks'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'tasks' AND column_name = 'version'
  ) THEN
    DROP TABLE public.tasks CASCADE;
  END IF;
END
$$;

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS public.vits_schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE SEQUENCE IF NOT EXISTS public.vits_change_seq START WITH 1 INCREMENT BY 1;

-- 1. users
CREATE TABLE IF NOT EXISTS public.users (
  id TEXT PRIMARY KEY,
  university_id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('student', 'oic', 'admin')),
  department TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  password_hash TEXT NOT NULL,
  section_ids TEXT[] NOT NULL DEFAULT '{}',
  section_names TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. devices
CREATE TABLE IF NOT EXISTS public.devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL CHECK (client_id IN ('mobile', 'admin')),
  device_name TEXT NOT NULL,
  public_key TEXT,
  push_token TEXT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. sessions
CREATE TABLE IF NOT EXISTS public.sessions (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL CHECK (client_id IN ('mobile', 'admin')),
  device_id TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL,
  used_at TIMESTAMPTZ,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.trust_keys (
  kid TEXT PRIMARY KEY,
  alg TEXT NOT NULL CHECK (alg = 'Ed25519'),
  public_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'retiring', 'revoked')),
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ
);

-- 4. semesters
CREATE TABLE IF NOT EXISTS public.semesters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  published_shifts_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. sections
CREATE TABLE IF NOT EXISTS public.sections (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  location TEXT NOT NULL,
  oic_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. section_members
CREATE TABLE IF NOT EXISTS public.section_members (
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (section_id, user_id)
);

-- 7. schedule_templates
CREATE TABLE IF NOT EXISTS public.schedule_templates (
  id TEXT PRIMARY KEY,
  semester_id TEXT NOT NULL REFERENCES public.semesters(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  day_of_week TEXT NOT NULL CHECK (day_of_week IN ('Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun')),
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  slots_required INTEGER NOT NULL DEFAULT 1,
  assigned_student_names TEXT[] NOT NULL DEFAULT '{}'
);

-- 8. shifts
CREATE TABLE IF NOT EXISTS public.shifts (
  id TEXT PRIMARY KEY,
  semester_id TEXT NOT NULL REFERENCES public.semesters(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  oic_name TEXT NOT NULL,
  shift_date DATE NOT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  duration_minutes INTEGER NOT NULL,
  role_in_shift TEXT NOT NULL CHECK (role_in_shift IN ('student', 'oic')),
  status TEXT NOT NULL CHECK (status IN ('scheduled', 'in_progress', 'completed', 'missed', 'excused', 'swapped', 'cancelled')),
  check_in_at TIMESTAMPTZ,
  check_out_at TIMESTAMPTZ,
  verification_status TEXT NOT NULL DEFAULT 'none' CHECK (verification_status IN ('none', 'verified', 'flagged', 'pending_sync')),
  signed_off_by TEXT,
  signed_off_at TIMESTAMPTZ,
  signoff_remarks TEXT,
  version INTEGER NOT NULL DEFAULT 1
);

-- 9. duty_certificates
CREATE TABLE IF NOT EXISTS public.duty_certificates (
  id TEXT PRIMARY KEY,
  oic_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  shift_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  oic_device_pubkey TEXT NOT NULL,
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ NOT NULL,
  kid TEXT NOT NULL,
  sig TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.student_pass_certificates (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  student_device_pubkey TEXT NOT NULL,
  valid_from TIMESTAMPTZ NOT NULL,
  valid_until TIMESTAMPTZ NOT NULL,
  kid TEXT NOT NULL,
  sig TEXT NOT NULL
);

-- 10. attendance
CREATE TABLE IF NOT EXISTS public.attendance (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  oic_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  shift_id TEXT NOT NULL REFERENCES public.shifts(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL,
  qr_nonce TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('IN', 'OUT')),
  oic_ts TIMESTAMPTZ NOT NULL,
  server_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (student_id, qr_nonce)
);

-- 11. tasks
CREATE TABLE IF NOT EXISTS public.tasks (
  id TEXT PRIMARY KEY,
  shift_id TEXT NOT NULL REFERENCES public.shifts(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('shelving', 'circulation', 'inventory', 'desk_support')),
  assigned_to_user_id TEXT REFERENCES public.users(id) ON DELETE SET NULL,
  created_by_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL CHECK (status IN ('todo', 'in_progress', 'done', 'verified')),
  completed_at TIMESTAMPTZ,
  version INTEGER NOT NULL DEFAULT 1
);

-- 12. swap_requests
CREATE TABLE IF NOT EXISTS public.swap_requests (
  id TEXT PRIMARY KEY,
  semester_id TEXT NOT NULL REFERENCES public.semesters(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  requester_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  requester_shift_id TEXT NOT NULL,
  target_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  target_shift_id TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'pending_endorsement', 'endorsed', 'approved', 'rejected', 'cancelled')),
  endorsed_by TEXT,
  endorsed_at TIMESTAMPTZ,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  decision_remarks TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INTEGER NOT NULL DEFAULT 1
);

-- 13. leave_requests
CREATE TABLE IF NOT EXISTS public.leave_requests (
  id TEXT PRIMARY KEY,
  semester_id TEXT NOT NULL REFERENCES public.semesters(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  requester_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  shift_id TEXT NOT NULL,
  leave_type TEXT NOT NULL CHECK (leave_type IN ('sick', 'academic', 'emergency', 'official')),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'pending_endorsement', 'endorsed', 'approved', 'rejected', 'cancelled')),
  endorsed_by TEXT,
  endorsed_at TIMESTAMPTZ,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  decision_remarks TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INTEGER NOT NULL DEFAULT 1
);

-- 14. request_events
CREATE TABLE IF NOT EXISTS public.request_events (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  request_kind TEXT NOT NULL CHECK (request_kind IN ('swap', 'leave')),
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('student', 'oic', 'admin')),
  from_status TEXT,
  to_status TEXT NOT NULL,
  remarks TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. attachments
CREATE TABLE IF NOT EXISTS public.attachments (
  id TEXT PRIMARY KEY,
  leave_request_id TEXT REFERENCES public.leave_requests(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  storage_path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 16. visitor_logs
CREATE TABLE IF NOT EXISTS public.visitor_logs (
  id TEXT PRIMARY KEY,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  recorded_by_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  visitor_name TEXT NOT NULL,
  visitor_id_number TEXT,
  affiliation TEXT NOT NULL CHECK (affiliation IN ('university_student', 'faculty_staff', 'alumni', 'external_guest')),
  college_or_org TEXT,
  purpose TEXT NOT NULL,
  log_date DATE NOT NULL,
  checked_in_at TIMESTAMPTZ NOT NULL,
  checked_out_at TIMESTAMPTZ,
  notes TEXT,
  deleted_at TIMESTAMPTZ,
  deleted_by_user_id TEXT,
  deleted_by_name TEXT,
  delete_reason TEXT,
  version INTEGER NOT NULL DEFAULT 1
);

-- 17. baggage_records
CREATE TABLE IF NOT EXISTS public.baggage_records (
  id TEXT PRIMARY KEY,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  visitor_log_id TEXT REFERENCES public.visitor_logs(id) ON DELETE SET NULL,
  owner_name TEXT NOT NULL,
  owner_id_number TEXT NOT NULL,
  locker_or_claim_tag TEXT NOT NULL,
  item_description TEXT,
  status TEXT NOT NULL CHECK (status IN ('deposited', 'returned', 'unclaimed_flagged')),
  log_date DATE NOT NULL,
  deposited_at TIMESTAMPTZ NOT NULL,
  received_by_name TEXT NOT NULL,
  returned_at TIMESTAMPTZ,
  notes TEXT,
  deleted_at TIMESTAMPTZ,
  deleted_by_user_id TEXT,
  deleted_by_name TEXT,
  delete_reason TEXT,
  version INTEGER NOT NULL DEFAULT 1
);

-- 18. paper_loans
CREATE TABLE IF NOT EXISTS public.paper_loans (
  id TEXT PRIMARY KEY,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  paper_code TEXT NOT NULL,
  paper_title TEXT NOT NULL,
  paper_authors TEXT,
  paper_type TEXT NOT NULL CHECK (paper_type IN ('thesis', 'dissertation', 'capstone', 'journal_issue', 'archival_paper', 'other')),
  borrower_name TEXT NOT NULL,
  borrower_id_number TEXT NOT NULL,
  borrower_department TEXT,
  collateral_id_type TEXT,
  status TEXT NOT NULL CHECK (status IN ('borrowed', 'returned', 'overdue_in_room')),
  log_date DATE NOT NULL,
  borrowed_at TIMESTAMPTZ NOT NULL,
  issued_by_name TEXT NOT NULL,
  returned_at TIMESTAMPTZ,
  return_condition_notes TEXT,
  deleted_at TIMESTAMPTZ,
  deleted_by_user_id TEXT,
  deleted_by_name TEXT,
  delete_reason TEXT,
  version INTEGER NOT NULL DEFAULT 1
);

-- 19. hour_caps
CREATE TABLE IF NOT EXISTS public.hour_caps (
  semester_id TEXT PRIMARY KEY REFERENCES public.semesters(id) ON DELETE CASCADE,
  weekly_max_hours INTEGER NOT NULL,
  semester_required_hours INTEGER NOT NULL,
  semester_max_hours INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 20. sync_batches
CREATE TABLE IF NOT EXISTS public.sync_batches (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  applied_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  ops JSONB NOT NULL DEFAULT '[]'::jsonb
);

-- 21. discrepancies
CREATE TABLE IF NOT EXISTS public.discrepancies (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('clock_drift', 'unrostered_scan', 'invalid_signature', 'missing_timeout', 'self_action')),
  severity TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  shift_id TEXT,
  oic_name TEXT,
  section_name TEXT,
  summary TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolution_notes TEXT,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ
);

-- 22. audit_log
CREATE TABLE IF NOT EXISTS public.audit_log (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Incremental sync ledger fed by triggers / repository writes
CREATE TABLE IF NOT EXISTS public.change_ledger (
  change_seq BIGINT PRIMARY KEY DEFAULT nextval('public.vits_change_seq'),
  table_name TEXT NOT NULL,
  record_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  data JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  target_user_ids TEXT[],
  target_section_ids TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes (hot query paths + FK covering indexes)
CREATE INDEX IF NOT EXISTS idx_devices_user_id ON public.devices (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON public.sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_family ON public.sessions (family_id);
CREATE INDEX IF NOT EXISTS idx_sections_oic_user_id ON public.sections (oic_user_id);
CREATE INDEX IF NOT EXISTS idx_section_members_user_id ON public.section_members (user_id);
CREATE INDEX IF NOT EXISTS idx_schedule_templates_semester_id ON public.schedule_templates (semester_id);
CREATE INDEX IF NOT EXISTS idx_schedule_templates_section_id ON public.schedule_templates (section_id);
CREATE INDEX IF NOT EXISTS idx_shifts_semester_id ON public.shifts (semester_id);
CREATE INDEX IF NOT EXISTS idx_shifts_user_date ON public.shifts (user_id, shift_date);
CREATE INDEX IF NOT EXISTS idx_shifts_section_date ON public.shifts (section_id, shift_date);
CREATE INDEX IF NOT EXISTS idx_duty_certificates_oic_id ON public.duty_certificates (oic_id);
CREATE INDEX IF NOT EXISTS idx_student_pass_certs_student_id ON public.student_pass_certificates (student_id);
CREATE INDEX IF NOT EXISTS idx_attendance_oic_id ON public.attendance (oic_id);
CREATE INDEX IF NOT EXISTS idx_attendance_shift_id ON public.attendance (shift_id);
CREATE INDEX IF NOT EXISTS idx_tasks_shift ON public.tasks (shift_id);
CREATE INDEX IF NOT EXISTS idx_tasks_section_id ON public.tasks (section_id);
CREATE INDEX IF NOT EXISTS idx_tasks_assigned_to ON public.tasks (assigned_to_user_id);
CREATE INDEX IF NOT EXISTS idx_tasks_created_by ON public.tasks (created_by_user_id);
CREATE INDEX IF NOT EXISTS idx_swap_requests_semester_id ON public.swap_requests (semester_id);
CREATE INDEX IF NOT EXISTS idx_swap_requests_section_id ON public.swap_requests (section_id);
CREATE INDEX IF NOT EXISTS idx_swap_requests_requester_id ON public.swap_requests (requester_user_id);
CREATE INDEX IF NOT EXISTS idx_swap_requests_target_id ON public.swap_requests (target_user_id);
CREATE INDEX IF NOT EXISTS idx_leave_requests_semester_id ON public.leave_requests (semester_id);
CREATE INDEX IF NOT EXISTS idx_leave_requests_section_id ON public.leave_requests (section_id);
CREATE INDEX IF NOT EXISTS idx_leave_requests_requester_id ON public.leave_requests (requester_user_id);
CREATE INDEX IF NOT EXISTS idx_attachments_leave_request_id ON public.attachments (leave_request_id);
CREATE INDEX IF NOT EXISTS idx_visitor_logs_section_id ON public.visitor_logs (section_id);
CREATE INDEX IF NOT EXISTS idx_visitor_logs_recorded_by ON public.visitor_logs (recorded_by_user_id);
CREATE INDEX IF NOT EXISTS idx_visitor_logs_date_deleted ON public.visitor_logs (log_date, deleted_at);
CREATE INDEX IF NOT EXISTS idx_baggage_section_id ON public.baggage_records (section_id);
CREATE INDEX IF NOT EXISTS idx_baggage_visitor_log_id ON public.baggage_records (visitor_log_id);
CREATE INDEX IF NOT EXISTS idx_baggage_date_deleted ON public.baggage_records (log_date, deleted_at);
CREATE INDEX IF NOT EXISTS idx_paper_loans_section_id ON public.paper_loans (section_id);
CREATE INDEX IF NOT EXISTS idx_paper_loans_date_deleted ON public.paper_loans (log_date, deleted_at);
CREATE INDEX IF NOT EXISTS idx_sync_batches_user_id ON public.sync_batches (user_id);
CREATE INDEX IF NOT EXISTS idx_discrepancies_user_id ON public.discrepancies (user_id);
CREATE INDEX IF NOT EXISTS idx_change_ledger_seq ON public.change_ledger (change_seq);

-- Prevent physical SQL DELETE on Module 5 Visitor's Log tables (soft-delete only per D-003)
CREATE OR REPLACE FUNCTION public.vits_block_physical_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Physical DELETE is prohibited on %; use soft-delete (deleted_at + delete_reason).', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_delete_visitor_logs ON public.visitor_logs;
CREATE TRIGGER trg_block_delete_visitor_logs
  BEFORE DELETE ON public.visitor_logs
  FOR EACH ROW EXECUTE FUNCTION public.vits_block_physical_delete();

DROP TRIGGER IF EXISTS trg_block_delete_baggage_records ON public.baggage_records;
CREATE TRIGGER trg_block_delete_baggage_records
  BEFORE DELETE ON public.baggage_records
  FOR EACH ROW EXECUTE FUNCTION public.vits_block_physical_delete();

DROP TRIGGER IF EXISTS trg_block_delete_paper_loans ON public.paper_loans;
CREATE TRIGGER trg_block_delete_paper_loans
  BEFORE DELETE ON public.paper_loans
  FOR EACH ROW EXECUTE FUNCTION public.vits_block_physical_delete();

-- Deny-All RLS on every table (no anon/authenticated client policies)
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOR tbl IN
    SELECT tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', tbl);
  END LOOP;
END
$$;
