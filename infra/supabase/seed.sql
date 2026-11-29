-- VITS Idempotent Baseline Seed (Phase 9)
-- Password for all demo accounts: VitsDemo123!

INSERT INTO public.users (id, university_id, email, full_name, role, department, active, password_hash, section_ids, section_names)
VALUES
  (
    'usr-student-maria',
    '2024-10482',
    'student@university.edu',
    'Maria Santos',
    'student',
    'BS Library & Information Science',
    TRUE,
    'argon2id$t=2,m=16384,p=1$07070707070707070707070707070707$9d71157cfad2d532a0188d6a306ea3c03acda982c17fb95bd8361ae388ec3760',
    ARRAY['sec-periodicals', 'sec-reserve'],
    ARRAY['Periodicals & Serials', 'Reserve & Thesis Section']
  ),
  (
    'usr-student-liam',
    '2024-11904',
    'liam.villanueva@university.edu',
    'Liam Villanueva',
    'student',
    'BA History',
    TRUE,
    'argon2id$t=2,m=16384,p=1$07070707070707070707070707070707$9d71157cfad2d532a0188d6a306ea3c03acda982c17fb95bd8361ae388ec3760',
    ARRAY['sec-periodicals'],
    ARRAY['Periodicals & Serials']
  ),
  (
    'usr-oic-carlo',
    '2023-08119',
    'oic@university.edu',
    'Carlo Reyes',
    'oic',
    'BS Computer Science',
    TRUE,
    'argon2id$t=2,m=16384,p=1$07070707070707070707070707070707$9d71157cfad2d532a0188d6a306ea3c03acda982c17fb95bd8361ae388ec3760',
    ARRAY['sec-periodicals', 'sec-reserve'],
    ARRAY['Periodicals & Serials', 'Reserve & Thesis Section']
  ),
  (
    'usr-admin-elena',
    'ADM-00012',
    'admin@university.edu',
    'Elena Cruz',
    'admin',
    'University Main Library Administration',
    TRUE,
    'argon2id$t=2,m=16384,p=1$07070707070707070707070707070707$9d71157cfad2d532a0188d6a306ea3c03acda982c17fb95bd8361ae388ec3760',
    ARRAY[]::TEXT[],
    ARRAY[]::TEXT[]
  )
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.semesters (id, name, start_date, end_date, is_active, published_shifts_count)
VALUES
  ('sem-2026-1', '1st Semester AY 2026–2027', '2026-08-17', '2026-12-18', TRUE, 4),
  ('sem-2026-2', '2nd Semester AY 2026–2027', '2027-01-18', '2027-05-21', FALSE, 0)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.sections (id, code, name, location, oic_user_id, active)
VALUES
  ('sec-periodicals', 'PER', 'Periodicals & Serials', '2F East Wing', 'usr-oic-carlo', TRUE),
  ('sec-reserve', 'RES', 'Reserve & Thesis Section', '3F North Wing', 'usr-oic-carlo', TRUE),
  ('sec-circulation', 'CIR', 'Circulation & Baggage Desk', '1F Main Lobby', NULL, TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.section_members (section_id, user_id)
VALUES
  ('sec-periodicals', 'usr-student-maria'),
  ('sec-reserve', 'usr-student-maria'),
  ('sec-periodicals', 'usr-student-liam'),
  ('sec-periodicals', 'usr-oic-carlo'),
  ('sec-reserve', 'usr-oic-carlo')
ON CONFLICT (section_id, user_id) DO NOTHING;

INSERT INTO public.hour_caps (semester_id, weekly_max_hours, semester_required_hours, semester_max_hours)
VALUES
  ('sem-2026-1', 12, 90, 120)
ON CONFLICT (semester_id) DO NOTHING;

INSERT INTO public.schedule_templates (id, semester_id, section_id, day_of_week, start_time, end_time, slots_required, assigned_student_names)
VALUES
  ('tpl-1', 'sem-2026-1', 'sec-periodicals', 'Mon', '08:00', '12:00', 2, ARRAY['Maria Santos', 'Liam Villanueva']),
  ('tpl-2', 'sem-2026-1', 'sec-reserve', 'Wed', '13:00', '17:00', 1, ARRAY['Maria Santos'])
ON CONFLICT (id) DO NOTHING;
