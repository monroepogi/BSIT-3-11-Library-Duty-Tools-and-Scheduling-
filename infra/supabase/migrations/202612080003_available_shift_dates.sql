-- VITS Available Shift Dates & Student Shift Applications
-- Allows Admins and OICs to open specific dates for student shift self-requests,
-- and converts approved requests directly into scheduled shifts.

CREATE TABLE IF NOT EXISTS public.available_shift_dates (
  id TEXT PRIMARY KEY,
  semester_id TEXT NOT NULL REFERENCES public.semesters(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  shift_date DATE NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  slots_total INTEGER NOT NULL CHECK (slots_total BETWEEN 1 AND 20),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  notes TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  created_by_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.shift_applications (
  id TEXT PRIMARY KEY,
  available_date_id TEXT NOT NULL REFERENCES public.available_shift_dates(id) ON DELETE CASCADE,
  semester_id TEXT NOT NULL REFERENCES public.semesters(id) ON DELETE CASCADE,
  section_id TEXT NOT NULL REFERENCES public.sections(id) ON DELETE CASCADE,
  student_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  decision_remarks TEXT,
  shift_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_avail_dates_sem_date
  ON public.available_shift_dates (semester_id, shift_date);
CREATE INDEX IF NOT EXISTS idx_avail_dates_section_status
  ON public.available_shift_dates (section_id, status);
CREATE INDEX IF NOT EXISTS idx_shift_apps_avail_date
  ON public.shift_applications (available_date_id, status);
CREATE INDEX IF NOT EXISTS idx_shift_apps_student
  ON public.shift_applications (student_user_id, created_at DESC);

ALTER TABLE public.available_shift_dates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.available_shift_dates FORCE ROW LEVEL SECURITY;
ALTER TABLE public.shift_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shift_applications FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.available_shift_dates FROM PUBLIC;
REVOKE ALL ON TABLE public.shift_applications FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.available_shift_dates FROM anon;
    REVOKE ALL ON TABLE public.shift_applications FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.available_shift_dates FROM authenticated;
    REVOKE ALL ON TABLE public.shift_applications FROM authenticated;
  END IF;
END
$$;
