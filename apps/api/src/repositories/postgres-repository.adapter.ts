import { Inject, Injectable } from '@nestjs/common';
import type {
  CreateUserDto,
  ShiftDto,
  SyncPullChangeDto,
  TaskDto,
  UserProfileDto,
  VisitorLogDto,
} from '@vits/shared-types';
import { hashPasswordArgon2id } from '../common/password.util';
import { DualSupabaseService, type QueryExecutor } from '../database/dual-supabase.service';
import { DEMO_API_PASSWORD } from './in-memory.store';
import type { VitsRepositoryPort } from './repository.contract';

interface UserRow {
  id: string;
  university_id: string;
  email: string;
  full_name: string;
  role: UserProfileDto['role'];
  department: string;
  active: boolean;
  section_ids: string[];
  section_names: string[];
}

interface ShiftRow {
  id: string;
  semester_id: string;
  section_id: string;
  section_code: string;
  section_name: string;
  location: string;
  user_id: string;
  user_full_name: string;
  oic_name: string;
  shift_date: string;
  starts_at: string;
  ends_at: string;
  duration_minutes: number;
  role_in_shift: ShiftDto['roleInShift'];
  status: ShiftDto['status'];
  check_in_at: string | null;
  check_out_at: string | null;
  verification_status: ShiftDto['attendance']['verificationStatus'];
  signed_off_by: string | null;
  signed_off_at: string | null;
  signoff_remarks: string | null;
  version: number;
}

interface TaskRow {
  id: string;
  shift_id: string;
  section_id: string;
  section_name: string;
  category: TaskDto['category'];
  assigned_to_user_id: string | null;
  assigned_to_name: string | null;
  created_by_user_id: string;
  created_by_name: string;
  title: string;
  description: string | null;
  status: TaskDto['status'];
  completed_at: string | null;
  version: number;
}

interface VisitorRow {
  id: string;
  section_id: string;
  section_name: string;
  recorded_by_user_id: string;
  recorded_by_name: string;
  visitor_name: string;
  visitor_id_number: string | null;
  affiliation: VisitorLogDto['affiliation'];
  college_or_org: string | null;
  purpose: string;
  log_date: string;
  checked_in_at: string;
  checked_out_at: string | null;
  notes: string | null;
  deleted_at: string | null;
  deleted_by_user_id: string | null;
  deleted_by_name: string | null;
  delete_reason: string | null;
  version: number;
}

interface ChangeRow {
  change_seq: number | string;
  table_name: SyncPullChangeDto['table'];
  record_id: string;
  op: SyncPullChangeDto['op'];
  data: Record<string, unknown>;
  version: number;
  target_user_ids: string[] | null;
  target_section_ids: string[] | null;
}

function mapUser(r: UserRow): UserProfileDto {
  return {
    id: r.id,
    universityId: r.university_id,
    email: r.email,
    fullName: r.full_name,
    role: r.role,
    department: r.department,
    active: r.active,
    sectionIds: r.section_ids ?? [],
    sectionNames: r.section_names ?? [],
  };
}

function mapShift(r: ShiftRow): ShiftDto {
  return {
    id: r.id,
    semesterId: r.semester_id,
    sectionId: r.section_id,
    sectionCode: r.section_code ?? 'LIB',
    sectionName: r.section_name ?? 'Library Section',
    location: r.location ?? 'PLV CEIT Library',
    userId: r.user_id,
    userFullName: r.user_full_name ?? r.user_id,
    oicName: r.oic_name,
    shiftDate: String(r.shift_date).slice(0, 10),
    startsAt: new Date(r.starts_at).toISOString(),
    endsAt: new Date(r.ends_at).toISOString(),
    durationMinutes: Number(r.duration_minutes),
    roleInShift: r.role_in_shift,
    status: r.status,
    attendance: {
      checkInAt: r.check_in_at ? new Date(r.check_in_at).toISOString() : null,
      checkOutAt: r.check_out_at ? new Date(r.check_out_at).toISOString() : null,
      verificationStatus: r.verification_status,
    },
    signedOffBy: r.signed_off_by,
    signedOffAt: r.signed_off_at ? new Date(r.signed_off_at).toISOString() : null,
    signoffRemarks: r.signoff_remarks,
    version: Number(r.version),
  };
}

function mapTask(r: TaskRow): TaskDto {
  return {
    id: r.id,
    shiftId: r.shift_id,
    sectionId: r.section_id,
    sectionName: r.section_name ?? 'Library Section',
    category: r.category,
    assignedToUserId: r.assigned_to_user_id,
    assignedToName: r.assigned_to_name,
    createdByUserId: r.created_by_user_id,
    createdByName: r.created_by_name ?? r.created_by_user_id,
    title: r.title,
    description: r.description,
    status: r.status,
    completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
    version: Number(r.version),
  };
}

function mapVisitor(r: VisitorRow): VisitorLogDto {
  return {
    id: r.id,
    sectionId: r.section_id,
    sectionName: r.section_name ?? 'Library Section',
    recordedByUserId: r.recorded_by_user_id,
    recordedByName: r.recorded_by_name ?? r.recorded_by_user_id,
    visitorName: r.visitor_name,
    visitorIdNumber: r.visitor_id_number,
    affiliation: r.affiliation,
    collegeOrOrg: r.college_or_org,
    purpose: r.purpose,
    logDate: String(r.log_date).slice(0, 10),
    checkedInAt: new Date(r.checked_in_at).toISOString(),
    checkedOutAt: r.checked_out_at ? new Date(r.checked_out_at).toISOString() : null,
    notes: r.notes,
    deletedAt: r.deleted_at ? new Date(r.deleted_at).toISOString() : null,
    deletedByUserId: r.deleted_by_user_id,
    deletedByName: r.deleted_by_name,
    deleteReason: r.delete_reason,
    version: Number(r.version),
  };
}

@Injectable()
export class PostgresRepositoryAdapter implements VitsRepositoryPort {
  constructor(@Inject(DualSupabaseService) private readonly db: QueryExecutor) {}

  async upsertUser(dto: CreateUserDto & { id: string }): Promise<UserProfileDto> {
    const email = dto.email.trim().toLowerCase();
    const sectionIds = dto.sectionIds ?? [];
    const pwHash = hashPasswordArgon2id(DEMO_API_PASSWORD);
    const res = await this.db.query<UserRow>(
      `INSERT INTO public.users (id, university_id, email, full_name, role, department, active, password_hash, section_ids, section_names)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, $8, $9)
       ON CONFLICT (email) DO UPDATE SET
         full_name = EXCLUDED.full_name,
         role = EXCLUDED.role,
         department = EXCLUDED.department,
         section_ids = EXCLUDED.section_ids
       RETURNING id, university_id, email, full_name, role, department, active, section_ids, section_names`,
      [
        dto.id,
        dto.universityId,
        email,
        dto.fullName,
        dto.role,
        dto.department,
        pwHash,
        sectionIds,
        sectionIds,
      ],
    );
    return mapUser(res.rows[0]);
  }

  async findUserByEmail(email: string): Promise<UserProfileDto | null> {
    const res = await this.db.query<UserRow>(
      `SELECT id, university_id, email, full_name, role, department, active, section_ids, section_names
       FROM public.users
       WHERE lower(email) = lower($1)
       LIMIT 1`,
      [email.trim()],
    );
    return res.rows[0] ? mapUser(res.rows[0]) : null;
  }

  async listUsers(): Promise<UserProfileDto[]> {
    const res = await this.db.query<UserRow>(
      `SELECT id, university_id, email, full_name, role, department, active, section_ids, section_names
       FROM public.users
       ORDER BY created_at ASC`,
    );
    return res.rows.map(mapUser);
  }

  async saveShift(shift: ShiftDto): Promise<ShiftDto> {
    await this.db.query(
      `INSERT INTO public.shifts (
         id, semester_id, section_id, user_id, oic_name, shift_date, starts_at, ends_at,
         duration_minutes, role_in_shift, status, check_in_at, check_out_at, verification_status,
         signed_off_by, signed_off_at, signoff_remarks, version
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         check_in_at = EXCLUDED.check_in_at,
         check_out_at = EXCLUDED.check_out_at,
         verification_status = EXCLUDED.verification_status,
         signed_off_by = EXCLUDED.signed_off_by,
         signed_off_at = EXCLUDED.signed_off_at,
         signoff_remarks = EXCLUDED.signoff_remarks,
         version = EXCLUDED.version`,
      [
        shift.id,
        shift.semesterId,
        shift.sectionId,
        shift.userId,
        shift.oicName,
        shift.shiftDate,
        shift.startsAt,
        shift.endsAt,
        shift.durationMinutes,
        shift.roleInShift,
        shift.status,
        shift.attendance.checkInAt,
        shift.attendance.checkOutAt,
        shift.attendance.verificationStatus,
        shift.signedOffBy,
        shift.signedOffAt,
        shift.signoffRemarks,
        shift.version,
      ],
    );
    return shift;
  }

  async listShiftsForUser(userId: string): Promise<ShiftDto[]> {
    const res = await this.db.query<ShiftRow>(
      `SELECT s.*, sec.code AS section_code, sec.name AS section_name, sec.location AS location, u.full_name AS user_full_name
       FROM public.shifts s
       LEFT JOIN public.sections sec ON sec.id = s.section_id
       LEFT JOIN public.users u ON u.id = s.user_id
       WHERE s.user_id = $1
       ORDER BY s.starts_at ASC`,
      [userId],
    );
    return res.rows.map(mapShift);
  }

  async saveTask(task: TaskDto): Promise<TaskDto> {
    await this.db.query(
      `INSERT INTO public.tasks (
         id, shift_id, section_id, category, assigned_to_user_id, created_by_user_id,
         title, description, status, completed_at, version
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET
         status = EXCLUDED.status,
         completed_at = EXCLUDED.completed_at,
         version = EXCLUDED.version`,
      [
        task.id,
        task.shiftId,
        task.sectionId,
        task.category,
        task.assignedToUserId,
        task.createdByUserId,
        task.title,
        task.description,
        task.status,
        task.completedAt,
        task.version,
      ],
    );
    return task;
  }

  async listTasks(shiftId?: string): Promise<TaskDto[]> {
    const res = shiftId
      ? await this.db.query<TaskRow>(
          `SELECT t.*, sec.name AS section_name, au.full_name AS assigned_to_name, cu.full_name AS created_by_name
           FROM public.tasks t
           LEFT JOIN public.sections sec ON sec.id = t.section_id
           LEFT JOIN public.users au ON au.id = t.assigned_to_user_id
           LEFT JOIN public.users cu ON cu.id = t.created_by_user_id
           WHERE t.shift_id = $1`,
          [shiftId],
        )
      : await this.db.query<TaskRow>(
          `SELECT t.*, sec.name AS section_name, au.full_name AS assigned_to_name, cu.full_name AS created_by_name
           FROM public.tasks t
           LEFT JOIN public.sections sec ON sec.id = t.section_id
           LEFT JOIN public.users au ON au.id = t.assigned_to_user_id
           LEFT JOIN public.users cu ON cu.id = t.created_by_user_id`,
        );
    return res.rows.map(mapTask);
  }

  async saveVisitor(visitor: VisitorLogDto): Promise<VisitorLogDto> {
    await this.db.query(
      `INSERT INTO public.visitor_logs (
         id, section_id, recorded_by_user_id, visitor_name, visitor_id_number, affiliation,
         college_or_org, purpose, log_date, checked_in_at, checked_out_at, notes,
         deleted_at, deleted_by_user_id, deleted_by_name, delete_reason, version
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       ON CONFLICT (id) DO UPDATE SET
         checked_out_at = EXCLUDED.checked_out_at,
         notes = EXCLUDED.notes,
         deleted_at = EXCLUDED.deleted_at,
         deleted_by_user_id = EXCLUDED.deleted_by_user_id,
         deleted_by_name = EXCLUDED.deleted_by_name,
         delete_reason = EXCLUDED.delete_reason,
         version = EXCLUDED.version`,
      [
        visitor.id,
        visitor.sectionId,
        visitor.recordedByUserId,
        visitor.visitorName,
        visitor.visitorIdNumber,
        visitor.affiliation,
        visitor.collegeOrOrg,
        visitor.purpose,
        visitor.logDate,
        visitor.checkedInAt,
        visitor.checkedOutAt,
        visitor.notes,
        visitor.deletedAt,
        visitor.deletedByUserId,
        visitor.deletedByName,
        visitor.deleteReason,
        visitor.version,
      ],
    );
    return visitor;
  }

  async listVisitors(includeDeleted: boolean): Promise<VisitorLogDto[]> {
    const res = await this.db.query<VisitorRow>(
      `SELECT v.*, sec.name AS section_name, u.full_name AS recorded_by_name
       FROM public.visitor_logs v
       LEFT JOIN public.sections sec ON sec.id = v.section_id
       LEFT JOIN public.users u ON u.id = v.recorded_by_user_id
       WHERE ($1::boolean = TRUE OR v.deleted_at IS NULL)
       ORDER BY v.checked_in_at DESC`,
      [includeDeleted],
    );
    return res.rows.map(mapVisitor);
  }

  async softDeleteVisitor(
    id: string,
    actorUserId: string,
    actorName: string,
    reason: string,
  ): Promise<VisitorLogDto | null> {
    const res = await this.db.query<VisitorRow>(
      `UPDATE public.visitor_logs
       SET deleted_at = NOW(),
           deleted_by_user_id = $2,
           deleted_by_name = $3,
           delete_reason = $4,
           version = version + 1
       WHERE id = $1
       RETURNING *`,
      [id, actorUserId, actorName, reason],
    );
    return res.rows[0] ? mapVisitor(res.rows[0]) : null;
  }

  async appendChange(
    entry: Omit<SyncPullChangeDto, 'changeSeq'> & {
      targetUserIds: string[] | null;
      targetSectionIds: string[] | null;
    },
  ): Promise<number> {
    const res = await this.db.query<{ change_seq: number | string }>(
      `INSERT INTO public.change_ledger (table_name, record_id, op, data, version, target_user_ids, target_section_ids)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
       RETURNING change_seq`,
      [
        entry.table,
        entry.id,
        entry.op,
        JSON.stringify(entry.data),
        entry.version,
        entry.targetUserIds,
        entry.targetSectionIds,
      ],
    );
    return Number(res.rows[0]?.change_seq ?? 0);
  }

  async pullChanges(user: UserProfileDto, cursor: number, limit: number) {
    const res = await this.db.query<ChangeRow>(
      `SELECT change_seq, table_name, record_id, op, data, version, target_user_ids, target_section_ids
       FROM public.change_ledger
       WHERE change_seq > $1
       ORDER BY change_seq ASC`,
      [cursor],
    );

    const eligible = res.rows.filter((entry) => {
      if (user.role === 'admin') return true;
      if (user.role === 'oic') {
        const inSec = entry.target_section_ids?.some((s) => user.sectionIds.includes(s)) ?? false;
        const own = entry.target_user_ids?.includes(user.id) ?? false;
        return inSec || own;
      }
      const own = entry.target_user_ids?.includes(user.id) ?? false;
      if (own) return true;
      if (
        entry.table_name === 'visitors' ||
        entry.table_name === 'baggage' ||
        entry.table_name === 'paper_loans'
      ) {
        const inSec = entry.target_section_ids?.some((s) => user.sectionIds.includes(s)) ?? false;
        return inSec && !entry.data['deletedAt'];
      }
      return false;
    });

    const page = eligible.slice(0, limit);
    const hasMore = eligible.length > limit;
    const nextCursor = page.length > 0 ? Number(page[page.length - 1].change_seq) : cursor;

    const changes: SyncPullChangeDto[] = page.map((r) => ({
      changeSeq: Number(r.change_seq),
      table: r.table_name,
      id: r.record_id,
      op: r.op,
      data: r.data,
      version: r.version,
    }));

    return { changes, nextCursor, hasMore };
  }
}
