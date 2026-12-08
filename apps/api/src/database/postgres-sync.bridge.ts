import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type {
  AuditLogEntryDto,
  AvailableShiftDateDto,
  BaggageRecordDto,
  HourCapDto,
  LeaveRequestDto,
  PaperLoanDto,
  RequestEventDto,
  ScheduleTemplateDto,
  SectionDto,
  SemesterDto,
  ShiftApplicationDto,
  ShiftDto,
  SwapRequestDto,
  TaskDto,
  TrustPublicKeyDto,
  VisitorLogDto,
} from '@vits/shared-types';
import {
  InMemoryApiStore,
  type AttendanceRecord,
  type ChangeLedgerEntry,
  type DiscrepancyRecord,
  type StoredMessageRecord,
  type StoredSessionRecord,
  type StoredUserRecord,
  type StorePersistenceHooks,
  type SyncBatchRecord,
} from '../repositories/in-memory.store';
import { DualSupabaseService } from './dual-supabase.service';

function formatPgDate(val: unknown): string {
  if (val instanceof Date) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(val ?? '');
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return s.slice(0, 10);
  }
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? s.slice(0, 10) : parsed.toISOString().slice(0, 10);
}

@Injectable()
export class PostgresSyncBridge implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PostgresSyncBridge.name);
  private writeChain: Promise<void> = Promise.resolve();
  private inFlightRefresh: Promise<void> | null = null;
  private schemaChecked = false;
  private lastHydratedAt = 0;
  private readonly refreshTtlMs = 5_000;

  constructor(
    @Inject(DualSupabaseService) private readonly dualDb: DualSupabaseService,
    @Inject(InMemoryApiStore) private readonly store: InMemoryApiStore,
  ) {}

  private enqueueWrite(sql: string, params: unknown[]): void {
    this.writeChain = this.writeChain
      .then(() => this.dualDb.writeWithMirror(sql, params))
      .catch((err) => {
        this.logger.error(
          `Postgres write-through failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  async onModuleInit(): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || !this.dualDb.isConfigured()) {
      return;
    }

    this.store.setPersistence(this.buildHooks());

    try {
      await this.hydrateStoreFromDatabase();
      this.logger.log(
        `Hydrated VITS API state from Postgres (${this.dualDb.getActiveTarget()}).`,
      );
    } catch (err) {
      this.logger.warn(
        `Postgres hydration skipped or partial (${err instanceof Error ? err.message : String(err)}); keeping seed fallback.`,
      );
    }
  }

  async flushWrites(): Promise<void> {
    await this.writeChain;
    await this.dualDb.flushPendingMirrors();
  }

  /**
   * Single-row primary-key lookup for a session not yet present in this instance's
   * in-memory cache (e.g. login handled by a different Vercel serverless instance).
   */
  async loadSessionById(sessionId: string): Promise<StoredSessionRecord | null> {
    if (process.env['NODE_ENV'] === 'test' || !this.dualDb.isConfigured()) {
      return null;
    }
    try {
      const res = await this.dualDb.query<Record<string, unknown>>(
        `SELECT id, family_id, user_id, client_id, device_id, refresh_token_hash, used_at, revoked, expires_at, created_at
         FROM public.sessions WHERE id = $1 LIMIT 1`,
        [sessionId],
      );
      const r = res.rows[0];
      if (!r) return null;
      const rec: StoredSessionRecord = {
        id: String(r['id']),
        familyId: String(r['family_id']),
        userId: String(r['user_id']),
        clientId: r['client_id'] as 'mobile' | 'admin',
        deviceId: String(r['device_id']),
        refreshTokenHash: String(r['refresh_token_hash']),
        usedAt: r['used_at'] ? new Date(String(r['used_at'])).toISOString() : null,
        revoked: Boolean(r['revoked']),
        expiresAt: new Date(String(r['expires_at'])).toISOString(),
      };
      this.store.sessions.set(rec.id, rec);
      return rec;
    } catch (err) {
      this.logger.warn(
        `Session lookup fallback failed (${err instanceof Error ? err.message : String(err)}).`,
      );
      return null;
    }
  }

  /**
   * Re-hydrates operational state from Postgres before handling a serverless request
   * so multiple Vercel instances stay consistent with the latest committed data.
   */
  async refreshForRequest(force = false): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || !this.dualDb.isConfigured()) {
      return;
    }
    if (!force && this.lastHydratedAt > 0 && Date.now() - this.lastHydratedAt < this.refreshTtlMs) {
      return;
    }
    if (!this.inFlightRefresh) {
      this.inFlightRefresh = this.writeChain
        .then(() => this.hydrateStoreFromDatabase())
        .catch((err) => {
          this.logger.warn(
            `Serverless request refresh skipped (${err instanceof Error ? err.message : String(err)}).`,
          );
        })
        .finally(() => {
          this.inFlightRefresh = null;
        });
    }
    await this.inFlightRefresh;
  }

  async onModuleDestroy(): Promise<void> {
    await this.flushWrites();
  }

  private buildHooks(): StorePersistenceHooks {
    const write = (sql: string, params: unknown[]) => this.enqueueWrite(sql, params);

    return {
      persistUser: (u: StoredUserRecord) =>
        write(
          `INSERT INTO public.users (id, university_id, email, full_name, role, department, active, password_hash, section_ids, section_names, rendered_minutes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (id) DO UPDATE SET
             university_id = EXCLUDED.university_id,
             email = EXCLUDED.email,
             full_name = EXCLUDED.full_name,
             role = EXCLUDED.role,
             department = EXCLUDED.department,
             active = EXCLUDED.active,
             password_hash = EXCLUDED.password_hash,
             section_ids = EXCLUDED.section_ids,
             section_names = EXCLUDED.section_names,
             rendered_minutes = EXCLUDED.rendered_minutes,
             updated_at = NOW()`,
          [
            u.profile.id,
            u.profile.universityId,
            u.profile.email,
            u.profile.fullName,
            u.profile.role,
            u.profile.department,
            u.profile.active,
            u.passwordHash,
            u.profile.sectionIds,
            u.profile.sectionNames,
            u.profile.renderedMinutes ?? 0,
          ],
        ),

      persistSession: (s: StoredSessionRecord) =>
        write(
          `INSERT INTO public.sessions (id, family_id, user_id, client_id, device_id, refresh_token_hash, used_at, revoked, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (id) DO UPDATE SET
             used_at = EXCLUDED.used_at,
             revoked = EXCLUDED.revoked`,
          [
            s.id,
            s.familyId,
            s.userId,
            s.clientId,
            s.deviceId,
            s.refreshTokenHash,
            s.usedAt,
            s.revoked,
            s.expiresAt,
          ],
        ),

      revokeSessionFamily: (familyId: string) =>
        write(`UPDATE public.sessions SET revoked = TRUE WHERE family_id = $1`, [familyId]),

      persistTrustKey: (k: TrustPublicKeyDto) =>
        write(
          `INSERT INTO public.trust_keys (kid, alg, public_key, status, valid_from, valid_until)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (kid) DO UPDATE SET
             public_key = EXCLUDED.public_key,
             status = EXCLUDED.status,
             valid_until = EXCLUDED.valid_until`,
          [k.kid, k.alg, k.publicKey, k.status, k.validFrom, k.validUntil],
        ),

      persistSemester: (sem: SemesterDto) =>
        write(
          `INSERT INTO public.semesters (id, name, start_date, end_date, is_active, published_shifts_count)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (id) DO UPDATE SET
             is_active = EXCLUDED.is_active,
             published_shifts_count = EXCLUDED.published_shifts_count`,
          [sem.id, sem.name, sem.startDate, sem.endDate, sem.isActive, sem.publishedShiftsCount],
        ),

      persistSection: (sec: SectionDto) =>
        write(
          `INSERT INTO public.sections (id, code, name, location, oic_user_id, active)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name,
             location = EXCLUDED.location,
             oic_user_id = EXCLUDED.oic_user_id,
             active = EXCLUDED.active`,
          [sec.id, sec.code, sec.name, sec.location, sec.oicUserId, sec.active],
        ),

      persistHourCap: (hc: HourCapDto) =>
        write(
          `INSERT INTO public.hour_caps (semester_id, weekly_max_hours, semester_required_hours, semester_max_hours, updated_at)
           VALUES ($1,$2,$3,$4,$5)
           ON CONFLICT (semester_id) DO UPDATE SET
             weekly_max_hours = EXCLUDED.weekly_max_hours,
             semester_required_hours = EXCLUDED.semester_required_hours,
             semester_max_hours = EXCLUDED.semester_max_hours,
             updated_at = EXCLUDED.updated_at`,
          [
            hc.semesterId,
            hc.weeklyMaxHours,
            hc.semesterRequiredHours,
            hc.semesterMaxHours,
            hc.updatedAt,
          ],
        ),

      persistScheduleTemplate: (t: ScheduleTemplateDto) =>
        write(
          `INSERT INTO public.schedule_templates (id, semester_id, section_id, day_of_week, start_time, end_time, slots_required, assigned_student_names)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO UPDATE SET
             slots_required = EXCLUDED.slots_required,
             assigned_student_names = EXCLUDED.assigned_student_names`,
          [
            t.id,
            t.semesterId,
            t.sectionId,
            t.dayOfWeek,
            t.startTime,
            t.endTime,
            t.slotsRequired,
            t.assignedStudentNames,
          ],
        ),

      deleteScheduleTemplate: (id: string) =>
        write(`DELETE FROM public.schedule_templates WHERE id = $1`, [id]),

      persistShift: (s: ShiftDto) =>
        write(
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
            s.id,
            s.semesterId,
            s.sectionId,
            s.userId,
            s.oicName,
            s.shiftDate,
            s.startsAt,
            s.endsAt,
            s.durationMinutes,
            s.roleInShift,
            s.status,
            s.attendance.checkInAt,
            s.attendance.checkOutAt,
            s.attendance.verificationStatus,
            s.signedOffBy,
            s.signedOffAt,
            s.signoffRemarks,
            s.version,
          ],
        ),

      persistAttendance: (a: AttendanceRecord) =>
        write(
          `INSERT INTO public.attendance (id, student_id, oic_id, shift_id, section_id, qr_nonce, action, oic_ts, server_received_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (student_id, qr_nonce) DO NOTHING`,
          [
            a.id,
            a.studentId,
            a.oicId,
            a.shiftId,
            a.sectionId,
            a.qrNonce,
            a.action,
            a.oicTs,
            a.serverReceivedAt,
          ],
        ),

      persistTask: (_t: TaskDto) => undefined,

      persistSwapRequest: (r: SwapRequestDto) => {
        write(
          `INSERT INTO public.swap_requests (
             id, semester_id, section_id, requester_user_id, requester_shift_id, target_user_id,
             target_shift_id, reason, status, endorsed_by, endorsed_at, decided_by, decided_at,
             decision_remarks, created_at, version
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             endorsed_by = EXCLUDED.endorsed_by,
             endorsed_at = EXCLUDED.endorsed_at,
             decided_by = EXCLUDED.decided_by,
             decided_at = EXCLUDED.decided_at,
             decision_remarks = EXCLUDED.decision_remarks,
             version = EXCLUDED.version`,
          [
            r.id,
            r.semesterId,
            r.sectionId,
            r.requesterUserId,
            r.requesterShiftId,
            r.targetUserId,
            r.targetShiftId,
            r.reason,
            r.status,
            r.endorsedBy,
            r.endorsedAt,
            r.decidedBy,
            r.decidedAt,
            r.decisionRemarks,
            r.createdAt,
            r.version,
          ],
        );
        for (const ev of r.events) {
          write(
            `INSERT INTO public.request_events (id, request_id, request_kind, actor_name, actor_role, from_status, to_status, remarks, created_at)
             VALUES ($1,$2,'swap',$3,$4,$5,$6,$7,$8)
             ON CONFLICT (id) DO NOTHING`,
            [ev.id, r.id, ev.actorName, ev.actorRole, ev.fromStatus, ev.toStatus, ev.remarks, ev.createdAt],
          );
        }
      },

      persistLeaveRequest: (r: LeaveRequestDto) => {
        write(
          `INSERT INTO public.leave_requests (
             id, semester_id, section_id, requester_user_id, shift_id, leave_type, reason,
             attachments_json, status, endorsed_by, endorsed_at, decided_by, decided_at, decision_remarks, created_at, version
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16)
           ON CONFLICT (id) DO UPDATE SET
             attachments_json = EXCLUDED.attachments_json,
             status = EXCLUDED.status,
             endorsed_by = EXCLUDED.endorsed_by,
             endorsed_at = EXCLUDED.endorsed_at,
             decided_by = EXCLUDED.decided_by,
             decided_at = EXCLUDED.decided_at,
             decision_remarks = EXCLUDED.decision_remarks,
             version = EXCLUDED.version`,
          [
            r.id,
            r.semesterId,
            r.sectionId,
            r.requesterUserId,
            r.shiftId,
            r.leaveType,
            r.reason,
            JSON.stringify(r.attachments ?? []),
            r.status,
            r.endorsedBy,
            r.endorsedAt,
            r.decidedBy,
            r.decidedAt,
            r.decisionRemarks,
            r.createdAt,
            r.version,
          ],
        );
        for (const ev of r.events) {
          write(
            `INSERT INTO public.request_events (id, request_id, request_kind, actor_name, actor_role, from_status, to_status, remarks, created_at)
             VALUES ($1,$2,'leave',$3,$4,$5,$6,$7,$8)
             ON CONFLICT (id) DO NOTHING`,
            [ev.id, r.id, ev.actorName, ev.actorRole, ev.fromStatus, ev.toStatus, ev.remarks, ev.createdAt],
          );
        }
      },

      persistVisitor: (v: VisitorLogDto) =>
        write(
          `INSERT INTO public.visitor_logs (
             id, section_id, recorded_by_user_id, visitor_name, visitor_id_number, affiliation,
             college_or_org, purpose, log_date, checked_in_at, checked_out_at, notes,
             deleted_at, deleted_by_user_id, deleted_by_name, delete_reason, version
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
           ON CONFLICT (id) DO UPDATE SET
             visitor_name = EXCLUDED.visitor_name,
             purpose = EXCLUDED.purpose,
             affiliation = EXCLUDED.affiliation,
             checked_out_at = EXCLUDED.checked_out_at,
             notes = EXCLUDED.notes,
             deleted_at = EXCLUDED.deleted_at,
             deleted_by_user_id = EXCLUDED.deleted_by_user_id,
             deleted_by_name = EXCLUDED.deleted_by_name,
             delete_reason = EXCLUDED.delete_reason,
             version = EXCLUDED.version`,
          [
            v.id,
            v.sectionId,
            v.recordedByUserId,
            v.visitorName,
            v.visitorIdNumber,
            v.affiliation,
            v.collegeOrOrg,
            v.purpose,
            v.logDate,
            v.checkedInAt,
            v.checkedOutAt,
            v.notes,
            v.deletedAt,
            v.deletedByUserId,
            v.deletedByName,
            v.deleteReason,
            v.version,
          ],
        ),

      persistBaggage: (b: BaggageRecordDto) =>
        write(
          `INSERT INTO public.baggage_records (
             id, section_id, visitor_log_id, owner_name, owner_id_number, locker_or_claim_tag,
             item_description, status, log_date, deposited_at, received_by_name, returned_at, notes,
             deleted_at, deleted_by_user_id, deleted_by_name, delete_reason, version
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
           ON CONFLICT (id) DO UPDATE SET
             owner_name = EXCLUDED.owner_name,
             locker_or_claim_tag = EXCLUDED.locker_or_claim_tag,
             item_description = EXCLUDED.item_description,
             status = EXCLUDED.status,
             returned_at = EXCLUDED.returned_at,
             notes = EXCLUDED.notes,
             deleted_at = EXCLUDED.deleted_at,
             deleted_by_user_id = EXCLUDED.deleted_by_user_id,
             deleted_by_name = EXCLUDED.deleted_by_name,
             delete_reason = EXCLUDED.delete_reason,
             version = EXCLUDED.version`,
          [
            b.id,
            b.sectionId,
            b.visitorLogId,
            b.ownerName,
            b.ownerIdNumber,
            b.lockerOrClaimTag,
            b.itemDescription,
            b.status,
            b.logDate,
            b.depositedAt,
            b.receivedByName,
            b.returnedAt,
            b.notes,
            b.deletedAt,
            b.deletedByUserId,
            b.deletedByName,
            b.deleteReason,
            b.version,
          ],
        ),

      persistPaperLoan: (p: PaperLoanDto) =>
        write(
          `INSERT INTO public.paper_loans (
             id, section_id, paper_code, paper_title, paper_authors, paper_type, borrower_name,
             borrower_id_number, borrower_department, collateral_id_type, status, log_date,
             borrowed_at, issued_by_name, returned_at, return_condition_notes,
             deleted_at, deleted_by_user_id, deleted_by_name, delete_reason, version
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
           ON CONFLICT (id) DO UPDATE SET
             paper_title = EXCLUDED.paper_title,
             borrower_name = EXCLUDED.borrower_name,
             paper_code = EXCLUDED.paper_code,
             status = EXCLUDED.status,
             returned_at = EXCLUDED.returned_at,
             return_condition_notes = EXCLUDED.return_condition_notes,
             deleted_at = EXCLUDED.deleted_at,
             deleted_by_user_id = EXCLUDED.deleted_by_user_id,
             deleted_by_name = EXCLUDED.deleted_by_name,
             delete_reason = EXCLUDED.delete_reason,
             version = EXCLUDED.version`,
          [
            p.id,
            p.sectionId,
            p.paperCode,
            p.paperTitle,
            p.paperAuthors,
            p.paperType,
            p.borrowerName,
            p.borrowerIdNumber,
            p.borrowerDepartment,
            p.collateralIdType,
            p.status,
            p.logDate,
            p.borrowedAt,
            p.issuedByName,
            p.returnedAt,
            p.returnConditionNotes,
            p.deletedAt,
            p.deletedByUserId,
            p.deletedByName,
            p.deleteReason,
            p.version,
          ],
        ),

      persistSyncBatch: (b: SyncBatchRecord) =>
        write(
          `INSERT INTO public.sync_batches (id, device_id, user_id, received_at, applied_count, duplicate_count, rejected_count, ops)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
           ON CONFLICT (id) DO NOTHING`,
          [
            b.id,
            b.deviceId,
            b.userId,
            b.receivedAt,
            b.appliedCount,
            b.duplicateCount,
            b.rejectedCount,
            JSON.stringify(b.ops ?? []),
          ],
        ),

      persistDiscrepancy: (d: DiscrepancyRecord) =>
        write(
          `INSERT INTO public.discrepancies (id, type, severity, user_id, shift_id, oic_name, section_name, summary, occurred_at, status, resolution_notes, resolved_by, resolved_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             resolution_notes = EXCLUDED.resolution_notes,
             resolved_by = EXCLUDED.resolved_by,
             resolved_at = EXCLUDED.resolved_at`,
          [
            d.id,
            d.type,
            d.severity,
            d.userId,
            d.shiftId,
            d.oicName ?? null,
            d.sectionName ?? null,
            d.summary,
            d.occurredAt,
            d.status ?? 'open',
            d.resolutionNotes ?? null,
            d.resolvedBy ?? null,
            d.resolvedAt ?? null,
          ],
        ),

      persistAudit: (a: AuditLogEntryDto) =>
        write(
          `INSERT INTO public.audit_log (id, actor_user_id, actor_name, action, entity_type, entity_id, details, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (id) DO NOTHING`,
          [a.id, a.actorUserId, a.actorName, a.action, a.entityType, a.entityId, a.details, a.createdAt],
        ),

      persistChange: (c: ChangeLedgerEntry) =>
        write(
          `INSERT INTO public.change_ledger (change_seq, table_name, record_id, op, data, version, target_user_ids, target_section_ids)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
           ON CONFLICT (change_seq) DO NOTHING`,
          [
            c.changeSeq,
            c.table,
            c.id,
            c.op,
            JSON.stringify(c.data),
            c.version,
            c.targetUserIds,
            c.targetSectionIds,
          ],
        ),

      persistAvailableShiftDate: (d: AvailableShiftDateDto) =>
        write(
          `INSERT INTO public.available_shift_dates
             (id, semester_id, section_id, shift_date, start_time, end_time, slots_total, status, notes, created_by_user_id, created_by_name, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             end_time = EXCLUDED.end_time,
             slots_total = EXCLUDED.slots_total,
             notes = EXCLUDED.notes`,
          [
            d.id,
            d.semesterId,
            d.sectionId,
            d.shiftDate,
            d.startTime,
            d.endTime,
            d.slotsTotal,
            d.status,
            d.notes,
            d.createdByUserId,
            d.createdByName,
            d.createdAt,
          ],
        ),

      deleteAvailableShiftDate: (id: string) =>
        write(`DELETE FROM public.available_shift_dates WHERE id = $1`, [id]),

      deleteScheduleDateCascade: (availableDateId: string, shiftDate: string, shiftIds: string[]) => {
        const idsParam = shiftIds.length > 0 ? shiftIds : null;
        write(
          `DELETE FROM public.attendance
           WHERE shift_id IN (SELECT id FROM public.shifts WHERE shift_date = $1::date)
              OR ($2::text[] IS NOT NULL AND shift_id = ANY($2))`,
          [shiftDate, idsParam],
        );
        write(
          `DELETE FROM public.swap_requests
           WHERE requester_shift_id IN (SELECT id FROM public.shifts WHERE shift_date = $1::date)
              OR target_shift_id IN (SELECT id FROM public.shifts WHERE shift_date = $1::date)
              OR ($2::text[] IS NOT NULL AND (requester_shift_id = ANY($2) OR target_shift_id = ANY($2)))`,
          [shiftDate, idsParam],
        );
        write(
          `DELETE FROM public.leave_requests
           WHERE shift_id IN (SELECT id FROM public.shifts WHERE shift_date = $1::date)
              OR ($2::text[] IS NOT NULL AND shift_id = ANY($2))`,
          [shiftDate, idsParam],
        );
        write(
          `DELETE FROM public.discrepancies
           WHERE shift_id IN (SELECT id FROM public.shifts WHERE shift_date = $1::date)
              OR ($2::text[] IS NOT NULL AND shift_id = ANY($2))`,
          [shiftDate, idsParam],
        );
        write(
          `DELETE FROM public.shift_applications
           WHERE available_date_id = $1
              OR shift_id IN (SELECT id FROM public.shifts WHERE shift_date = $2::date)
              OR ($3::text[] IS NOT NULL AND shift_id = ANY($3))`,
          [availableDateId, shiftDate, idsParam],
        );
        write(
          `DELETE FROM public.shifts
           WHERE shift_date = $1::date
              OR ($2::text[] IS NOT NULL AND id = ANY($2))`,
          [shiftDate, idsParam],
        );
        write(`DELETE FROM public.available_shift_dates WHERE id = $1`, [availableDateId]);
      },

      persistShiftApplication: (a: ShiftApplicationDto) =>
        write(
          `INSERT INTO public.shift_applications
             (id, available_date_id, semester_id, section_id, student_user_id, notes, status, decided_by, decided_at, decision_remarks, shift_id, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             decided_by = EXCLUDED.decided_by,
             decided_at = EXCLUDED.decided_at,
             decision_remarks = EXCLUDED.decision_remarks,
             shift_id = EXCLUDED.shift_id`,
          [
            a.id,
            a.availableDateId,
            a.semesterId,
            a.sectionId,
            a.studentUserId,
            a.notes,
            a.status,
            a.decidedBy,
            a.decidedAt,
            a.decisionRemarks,
            a.shiftId,
            a.createdAt,
          ],
        ),

      persistMessage: (m: StoredMessageRecord) =>
        write(
          `INSERT INTO public.messages (id, sender_user_id, recipient_user_id, body, created_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id) DO NOTHING`,
          [m.id, m.from, m.to, m.text, m.createdAt],
        ),
    };
  }

  private async hydrateStoreFromDatabase(): Promise<void> {
    if (!this.schemaChecked) {
      this.schemaChecked = true;
      await Promise.all([
        this.dualDb
          .writeWithMirror(
            'ALTER TABLE public.users ADD COLUMN IF NOT EXISTS rendered_minutes INTEGER NOT NULL DEFAULT 0',
            [],
          )
          .catch(() => undefined),
        this.dualDb
          .writeWithMirror(
            "ALTER TABLE public.leave_requests ADD COLUMN IF NOT EXISTS attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb",
            [],
          )
          .catch(() => undefined),
      ]);
    }

    const usersRes = await this.dualDb.query<Record<string, unknown>>(
      `SELECT id, university_id, email, full_name, role, department, active, password_hash, section_ids, section_names, COALESCE(rendered_minutes, 0) AS rendered_minutes
       FROM public.users
       ORDER BY (role != 'student') DESC, (id LIKE 'usr-%') DESC, updated_at DESC
       LIMIT 1000`,
    );
    if (usersRes.rows.length === 0) {
      return;
    }

    const userMap = new Map<string, StoredUserRecord>();
    const hydratedUsers: StoredUserRecord[] = usersRes.rows.map((r) => {
      const rec: StoredUserRecord = {
        profile: {
          id: String(r['id']),
          universityId: String(r['university_id']),
          email: String(r['email']),
          fullName: String(r['full_name']),
          role: r['role'] as StoredUserRecord['profile']['role'],
          department: String(r['department']),
          active: Boolean(r['active']),
          sectionIds: (r['section_ids'] as string[]) ?? [],
          sectionNames: (r['section_names'] as string[]) ?? [],
          renderedMinutes: Number(r['rendered_minutes'] ?? 0),
        },
        passwordHash: String(r['password_hash']),
      };
      userMap.set(rec.profile.id, rec);
      return rec;
    });

    const [
      semRes,
      secRes,
      capRes,
      tplRes,
      shiftRes,
      swapRes,
      leaveRes,
      eventRes,
      visRes,
      bagRes,
      papRes,
      batchRes,
      discRes,
      audRes,
      sessRes,
      attRes,
      chgRes,
      msgRes,
      availRes,
      appRes,
    ] = await Promise.all([
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.semesters ORDER BY start_date ASC'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.sections ORDER BY code ASC'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.hour_caps LIMIT 1'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.schedule_templates LIMIT 200'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.shifts ORDER BY starts_at DESC LIMIT 600'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.swap_requests ORDER BY created_at DESC LIMIT 300'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.leave_requests ORDER BY created_at DESC LIMIT 300'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.request_events ORDER BY created_at DESC LIMIT 500'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.visitor_logs ORDER BY checked_in_at DESC LIMIT 600'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.baggage_records ORDER BY deposited_at DESC LIMIT 600'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.paper_loans ORDER BY borrowed_at DESC LIMIT 600'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.sync_batches ORDER BY received_at DESC LIMIT 100'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.discrepancies ORDER BY occurred_at DESC LIMIT 500'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.audit_log ORDER BY created_at DESC LIMIT 200'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.sessions WHERE revoked = FALSE ORDER BY created_at DESC LIMIT 200'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.attendance ORDER BY oic_ts DESC LIMIT 600'),
      this.dualDb.query<Record<string, unknown>>('SELECT * FROM public.change_ledger ORDER BY change_seq DESC LIMIT 500'),
      this.dualDb
        .query<Record<string, unknown>>(
          'SELECT id, sender_user_id, recipient_user_id, body, created_at FROM public.messages ORDER BY created_at DESC LIMIT 300',
        )
        .catch(() => ({ rows: [] as Record<string, unknown>[] })),
      this.dualDb
        .query<Record<string, unknown>>(
          'SELECT * FROM public.available_shift_dates ORDER BY shift_date ASC LIMIT 300',
        )
        .catch(() => ({ rows: [] as Record<string, unknown>[] })),
      this.dualDb
        .query<Record<string, unknown>>(
          'SELECT * FROM public.shift_applications ORDER BY created_at DESC LIMIT 600',
        )
        .catch(() => ({ rows: [] as Record<string, unknown>[] })),
    ]);

    const secMap = new Map<string, SectionDto>();
    const hydratedSections: SectionDto[] = secRes.rows.map((r) => {
      const oicId = r['oic_user_id'] ? String(r['oic_user_id']) : null;
      const dto: SectionDto = {
        id: String(r['id']),
        code: String(r['code']),
        name: String(r['name']),
        location: String(r['location']),
        oicUserId: oicId,
        oicName: oicId ? (userMap.get(oicId)?.profile.fullName ?? null) : null,
        memberCount: hydratedUsers.filter((u) => u.profile.sectionIds.includes(String(r['id']))).length,
        active: Boolean(r['active']),
      };
      secMap.set(dto.id, dto);
      return dto;
    });

    const eventsByReq = new Map<string, RequestEventDto[]>();
    for (const r of eventRes.rows) {
      const reqId = String(r['request_id']);
      const list = eventsByReq.get(reqId) ?? [];
      list.push({
        id: String(r['id']),
        actorName: String(r['actor_name']),
        actorRole: r['actor_role'] as RequestEventDto['actorRole'],
        fromStatus: (r['from_status'] as RequestEventDto['fromStatus']) ?? null,
        toStatus: r['to_status'] as RequestEventDto['toStatus'],
        remarks: (r['remarks'] as string) ?? null,
        createdAt: new Date(String(r['created_at'])).toISOString(),
      });
      eventsByReq.set(reqId, list);
    }

    this.store.users.splice(0, this.store.users.length, ...hydratedUsers);
    this.store.sections.splice(0, this.store.sections.length, ...hydratedSections);

    if (semRes.rows.length > 0) {
      this.store.semesters.splice(
        0,
        this.store.semesters.length,
        ...semRes.rows.map((r) => ({
          id: String(r['id']),
          name: String(r['name']),
          startDate: formatPgDate(r['start_date']),
          endDate: formatPgDate(r['end_date']),
          isActive: Boolean(r['is_active']),
          publishedShiftsCount: Number(r['published_shifts_count'] ?? 0),
        })),
      );
    }

    if (capRes.rows[0]) {
      const r = capRes.rows[0];
      this.store.hourCap = {
        semesterId: String(r['semester_id']),
        weeklyMaxHours: Number(r['weekly_max_hours']),
        semesterRequiredHours: Number(r['semester_required_hours']),
        semesterMaxHours: Number(r['semester_max_hours']),
        updatedAt: new Date(String(r['updated_at'])).toISOString(),
      };
    }

    const activeSem =
      this.store.semesters.find((s) => s.isActive) ?? this.store.semesters[0];
    this.store.hoursByUserId.clear();
    for (const u of hydratedUsers) {
      const mins = u.profile.renderedMinutes ?? 0;
      this.store.hoursByUserId.set(u.profile.id, {
        semesterId: activeSem?.id ?? 'sem-2026-1',
        semesterName: activeSem?.name ?? '1st Semester AY 2026–2027',
        renderedMinutes: mins,
        weeklyRenderedMinutes: mins,
        approvedLeaveMinutes: 0,
        pendingMinutes: 0,
        semesterCapMinutes: (this.store.hourCap.semesterMaxHours || 20) * 60,
        weeklyCapMinutes: (this.store.hourCap.weeklyMaxHours || 12) * 60,
      });
    }

    this.store.scheduleTemplates.splice(
      0,
      this.store.scheduleTemplates.length,
      ...tplRes.rows.map((r) => {
        const sid = String(r['section_id']);
        return {
          id: String(r['id']),
          semesterId: String(r['semester_id']),
          sectionId: sid,
          sectionName: secMap.get(sid)?.name ?? this.store.getSectionName(sid),
          dayOfWeek: r['day_of_week'] as ScheduleTemplateDto['dayOfWeek'],
          startTime: String(r['start_time']),
          endTime: String(r['end_time']),
          slotsRequired: Number(r['slots_required']),
          assignedStudentNames: (r['assigned_student_names'] as string[]) ?? [],
        };
      }),
    );

    this.store.shifts.splice(
      0,
      this.store.shifts.length,
      ...shiftRes.rows.map((r) => {
        const sec = secMap.get(String(r['section_id']));
        const stu = userMap.get(String(r['user_id']));
        return {
          id: String(r['id']),
          semesterId: String(r['semester_id']),
          sectionId: String(r['section_id']),
          sectionCode: sec?.code ?? 'LIB',
          sectionName: sec?.name ?? this.store.getSectionName(String(r['section_id'])),
          location: sec?.location ?? 'PLV CEIT Library',
          userId: String(r['user_id']),
          userFullName: stu?.profile.fullName ?? String(r['user_id']),
          oicName: String(r['oic_name']),
          shiftDate: formatPgDate(r['shift_date']),
          startsAt: new Date(String(r['starts_at'])).toISOString(),
          endsAt: new Date(String(r['ends_at'])).toISOString(),
          durationMinutes: Number(r['duration_minutes']),
          roleInShift: r['role_in_shift'] as ShiftDto['roleInShift'],
          status: r['status'] as ShiftDto['status'],
          attendance: {
            checkInAt: r['check_in_at'] ? new Date(String(r['check_in_at'])).toISOString() : null,
            checkOutAt: r['check_out_at'] ? new Date(String(r['check_out_at'])).toISOString() : null,
            verificationStatus: r['verification_status'] as ShiftDto['attendance']['verificationStatus'],
          },
          signedOffBy: (r['signed_off_by'] as string) ?? null,
          signedOffAt: r['signed_off_at'] ? new Date(String(r['signed_off_at'])).toISOString() : null,
          signoffRemarks: (r['signoff_remarks'] as string) ?? null,
          version: Number(r['version']),
        };
      }),
    );

    this.store.tasks.splice(0, this.store.tasks.length);

    this.store.swapRequests.splice(
      0,
      this.store.swapRequests.length,
      ...swapRes.rows.map((r) => {
        const reqUid = String(r['requester_user_id']);
        const tgtUid = String(r['target_user_id']);
        const sid = String(r['section_id']);
        return {
          id: String(r['id']),
          kind: 'swap' as const,
          semesterId: String(r['semester_id']),
          sectionId: sid,
          sectionName: secMap.get(sid)?.name ?? this.store.getSectionName(sid),
          requesterUserId: reqUid,
          requesterName: userMap.get(reqUid)?.profile.fullName ?? reqUid,
          requesterShiftId: String(r['requester_shift_id']),
          requesterShiftLabel: String(r['requester_shift_id']),
          targetUserId: tgtUid,
          targetUserName: userMap.get(tgtUid)?.profile.fullName ?? tgtUid,
          targetShiftId: (r['target_shift_id'] as string) ?? null,
          targetShiftLabel: (r['target_shift_id'] as string) ?? null,
          reason: String(r['reason']),
          status: r['status'] as SwapRequestDto['status'],
          endorsedBy: (r['endorsed_by'] as string) ?? null,
          endorsedAt: r['endorsed_at'] ? new Date(String(r['endorsed_at'])).toISOString() : null,
          decidedBy: (r['decided_by'] as string) ?? null,
          decidedAt: r['decided_at'] ? new Date(String(r['decided_at'])).toISOString() : null,
          decisionRemarks: (r['decision_remarks'] as string) ?? null,
          createdAt: new Date(String(r['created_at'])).toISOString(),
          events: eventsByReq.get(String(r['id'])) ?? [],
          version: Number(r['version']),
        };
      }),
    );

    this.store.leaveRequests.splice(
      0,
      this.store.leaveRequests.length,
      ...leaveRes.rows.map((r) => {
        const reqUid = String(r['requester_user_id']);
        const sid = String(r['section_id']);
        return {
          id: String(r['id']),
          kind: 'leave' as const,
          semesterId: String(r['semester_id']),
          sectionId: sid,
          sectionName: secMap.get(sid)?.name ?? this.store.getSectionName(sid),
          requesterUserId: reqUid,
          requesterName: userMap.get(reqUid)?.profile.fullName ?? reqUid,
          shiftId: String(r['shift_id']),
          shiftLabel: String(r['shift_id']),
          leaveType: r['leave_type'] as LeaveRequestDto['leaveType'],
          reason: String(r['reason']),
          attachments: Array.isArray(r['attachments_json'])
            ? (r['attachments_json'] as LeaveRequestDto['attachments'])
            : [],
          status: r['status'] as LeaveRequestDto['status'],
          endorsedBy: (r['endorsed_by'] as string) ?? null,
          endorsedAt: r['endorsed_at'] ? new Date(String(r['endorsed_at'])).toISOString() : null,
          decidedBy: (r['decided_by'] as string) ?? null,
          decidedAt: r['decided_at'] ? new Date(String(r['decided_at'])).toISOString() : null,
          decisionRemarks: (r['decision_remarks'] as string) ?? null,
          createdAt: new Date(String(r['created_at'])).toISOString(),
          events: eventsByReq.get(String(r['id'])) ?? [],
          version: Number(r['version']),
        };
      }),
    );

    this.store.visitors.splice(
      0,
      this.store.visitors.length,
      ...visRes.rows.map((r) => {
        const sid = String(r['section_id']);
        const recUid = String(r['recorded_by_user_id']);
        return {
          id: String(r['id']),
          sectionId: sid,
          sectionName: secMap.get(sid)?.name ?? this.store.getSectionName(sid),
          recordedByUserId: recUid,
          recordedByName: userMap.get(recUid)?.profile.fullName ?? recUid,
          visitorName: String(r['visitor_name']),
          visitorIdNumber: (r['visitor_id_number'] as string) ?? null,
          affiliation: r['affiliation'] as VisitorLogDto['affiliation'],
          collegeOrOrg: (r['college_or_org'] as string) ?? null,
          purpose: String(r['purpose']),
          logDate: formatPgDate(r['log_date']),
          checkedInAt: new Date(String(r['checked_in_at'])).toISOString(),
          checkedOutAt: r['checked_out_at'] ? new Date(String(r['checked_out_at'])).toISOString() : null,
          notes: (r['notes'] as string) ?? null,
          deletedAt: r['deleted_at'] ? new Date(String(r['deleted_at'])).toISOString() : null,
          deletedByUserId: (r['deleted_by_user_id'] as string) ?? null,
          deletedByName: (r['deleted_by_name'] as string) ?? null,
          deleteReason: (r['delete_reason'] as string) ?? null,
          version: Number(r['version']),
        };
      }),
    );

    this.store.baggage.splice(
      0,
      this.store.baggage.length,
      ...bagRes.rows.map((r) => ({
        id: String(r['id']),
        sectionId: String(r['section_id']),
        sectionName: secMap.get(String(r['section_id']))?.name ?? 'Library Section',
        visitorLogId: (r['visitor_log_id'] as string) ?? null,
        ownerName: String(r['owner_name']),
        ownerIdNumber: String(r['owner_id_number']),
        lockerOrClaimTag: String(r['locker_or_claim_tag']),
        itemDescription: (r['item_description'] as string) ?? null,
        status: r['status'] as BaggageRecordDto['status'],
        logDate: formatPgDate(r['log_date']),
        depositedAt: new Date(String(r['deposited_at'])).toISOString(),
        receivedByName: String(r['received_by_name']),
        returnedAt: r['returned_at'] ? new Date(String(r['returned_at'])).toISOString() : null,
        notes: (r['notes'] as string) ?? null,
        deletedAt: r['deleted_at'] ? new Date(String(r['deleted_at'])).toISOString() : null,
        deletedByUserId: (r['deleted_by_user_id'] as string) ?? null,
        deletedByName: (r['deleted_by_name'] as string) ?? null,
        deleteReason: (r['delete_reason'] as string) ?? null,
        version: Number(r['version']),
      })),
    );

    this.store.paperLoans.splice(
      0,
      this.store.paperLoans.length,
      ...papRes.rows.map((r) => ({
        id: String(r['id']),
        sectionId: String(r['section_id']),
        sectionName: secMap.get(String(r['section_id']))?.name ?? 'Library Section',
        paperCode: String(r['paper_code']),
        paperTitle: String(r['paper_title']),
        paperAuthors: (r['paper_authors'] as string) ?? null,
        paperType: r['paper_type'] as PaperLoanDto['paperType'],
        borrowerName: String(r['borrower_name']),
        borrowerIdNumber: String(r['borrower_id_number']),
        borrowerDepartment: (r['borrower_department'] as string) ?? null,
        collateralIdType: (r['collateral_id_type'] as string) ?? null,
        status: r['status'] as PaperLoanDto['status'],
        logDate: formatPgDate(r['log_date']),
        borrowedAt: new Date(String(r['borrowed_at'])).toISOString(),
        issuedByName: String(r['issued_by_name']),
        returnedAt: r['returned_at'] ? new Date(String(r['returned_at'])).toISOString() : null,
        returnConditionNotes: (r['return_condition_notes'] as string) ?? null,
        deletedAt: r['deleted_at'] ? new Date(String(r['deleted_at'])).toISOString() : null,
        deletedByUserId: (r['deleted_by_user_id'] as string) ?? null,
        deletedByName: (r['deleted_by_name'] as string) ?? null,
        deleteReason: (r['delete_reason'] as string) ?? null,
        version: Number(r['version']),
      })),
    );

    this.store.syncBatches.splice(
      0,
      this.store.syncBatches.length,
      ...batchRes.rows.map((r) => ({
        id: String(r['id']),
        deviceId: String(r['device_id']),
        userId: String(r['user_id']),
        receivedAt: new Date(String(r['received_at'])).toISOString(),
        appliedCount: Number(r['applied_count']),
        duplicateCount: Number(r['duplicate_count']),
        rejectedCount: Number(r['rejected_count']),
        ops: (r['ops'] as SyncBatchRecord['ops']) ?? [],
      })),
    );

    this.store.discrepancies.splice(
      0,
      this.store.discrepancies.length,
      ...discRes.rows.map((r) => ({
        id: String(r['id']),
        type: r['type'] as DiscrepancyRecord['type'],
        severity: r['severity'] as DiscrepancyRecord['severity'],
        userId: String(r['user_id']),
        shiftId: (r['shift_id'] as string) ?? null,
        oicName: (r['oic_name'] as string) ?? undefined,
        sectionName: (r['section_name'] as string) ?? undefined,
        summary: String(r['summary']),
        occurredAt: new Date(String(r['occurred_at'])).toISOString(),
        status: (r['status'] as 'open' | 'resolved') ?? 'open',
        resolutionNotes: (r['resolution_notes'] as string) ?? null,
        resolvedBy: (r['resolved_by'] as string) ?? null,
        resolvedAt: r['resolved_at'] ? new Date(String(r['resolved_at'])).toISOString() : null,
      })),
    );

    this.store.auditLog.splice(
      0,
      this.store.auditLog.length,
      ...audRes.rows.map((r) => ({
        id: String(r['id']),
        actorUserId: String(r['actor_user_id']),
        actorName: String(r['actor_name']),
        action: String(r['action']),
        entityType: String(r['entity_type']),
        entityId: String(r['entity_id']),
        details: String(r['details'] ?? ''),
        createdAt: new Date(String(r['created_at'])).toISOString(),
      })),
    );

    this.store.sessions.clear();
    for (const r of sessRes.rows) {
      this.store.sessions.set(String(r['id']), {
        id: String(r['id']),
        familyId: String(r['family_id']),
        userId: String(r['user_id']),
        clientId: r['client_id'] as 'mobile' | 'admin',
        deviceId: String(r['device_id']),
        refreshTokenHash: String(r['refresh_token_hash']),
        usedAt: r['used_at'] ? new Date(String(r['used_at'])).toISOString() : null,
        revoked: Boolean(r['revoked']),
        expiresAt: new Date(String(r['expires_at'])).toISOString(),
      });
    }

    this.store.attendance.splice(
      0,
      this.store.attendance.length,
      ...attRes.rows.map((r) => ({
        id: String(r['id']),
        studentId: String(r['student_id']),
        oicId: String(r['oic_id']),
        shiftId: String(r['shift_id']),
        sectionId: String(r['section_id']),
        qrNonce: String(r['qr_nonce']),
        action: r['action'] as 'IN' | 'OUT',
        oicTs: new Date(String(r['oic_ts'])).toISOString(),
        serverReceivedAt: new Date(String(r['server_received_at'])).toISOString(),
      })),
    );

    this.store.messages.splice(
      0,
      this.store.messages.length,
      ...msgRes.rows.map((r) => ({
        id: String(r['id']),
        from: String(r['sender_user_id']),
        to: String(r['recipient_user_id']),
        text: String(r['body']),
        createdAt: new Date(String(r['created_at'])).toISOString(),
      })),
    );

    const ledger: ChangeLedgerEntry[] = [...chgRes.rows].reverse().map((r) => ({
      changeSeq: Number(r['change_seq']),
      table: r['table_name'] as ChangeLedgerEntry['table'],
      id: String(r['record_id']),
      op: r['op'] as 'upsert' | 'delete',
      data: (r['data'] as Record<string, unknown>) ?? {},
      version: Number(r['version']),
      targetUserIds: (r['target_user_ids'] as string[]) ?? null,
      targetSectionIds: (r['target_section_ids'] as string[]) ?? null,
    }));
    this.store.replaceChangeLedgerFromDb(ledger);

    for (const k of this.store.trustKeys) {
      this.store.persistence.persistTrustKey(k);
    }

    try {
      const availMap = new Map<string, AvailableShiftDateDto>();
      const list: AvailableShiftDateDto[] = availRes.rows.map((r) => {
        const secId = String(r['section_id']);
        const item: AvailableShiftDateDto = {
          id: String(r['id']),
          semesterId: String(r['semester_id']),
          sectionId: secId,
          sectionName: secMap.get(secId)?.name ?? this.store.getSectionName(secId),
          shiftDate: formatPgDate(r['shift_date']),
          startTime: String(r['start_time']),
          endTime: String(r['end_time']),
          slotsTotal: Number(r['slots_total']),
          slotsTaken: 0,
          pendingCount: 0,
          status: (String(r['status']) as AvailableShiftDateDto['status']) ?? 'open',
          notes: (r['notes'] as string) ?? null,
          createdByUserId: String(r['created_by_user_id']),
          createdByName: String(r['created_by_name']),
          createdAt: new Date(String(r['created_at'])).toISOString(),
        };
        availMap.set(item.id, item);
        return item;
      });
      this.store.availableShiftDates.splice(0, this.store.availableShiftDates.length, ...list);

      this.store.shiftApplications.splice(
        0,
        this.store.shiftApplications.length,
        ...appRes.rows.map((r) => {
          const avail = availMap.get(String(r['available_date_id']));
          const secId = String(r['section_id']);
          const stuId = String(r['student_user_id']);
          const stu = userMap.get(stuId);
          return {
            id: String(r['id']),
            availableDateId: String(r['available_date_id']),
            semesterId: String(r['semester_id']),
            sectionId: secId,
            sectionName: avail?.sectionName ?? secMap.get(secId)?.name ?? this.store.getSectionName(secId),
            shiftDate: avail?.shiftDate ?? '',
            startTime: avail?.startTime ?? '08:00',
            endTime: avail?.endTime ?? '17:00',
            studentUserId: stuId,
            studentName: stu?.profile.fullName ?? stuId,
            studentUniversityId: stu?.profile.universityId ?? '',
            notes: (r['notes'] as string) ?? null,
            status: String(r['status']) as ShiftApplicationDto['status'],
            decidedBy: (r['decided_by'] as string) ?? null,
            decidedAt: r['decided_at'] ? new Date(String(r['decided_at'])).toISOString() : null,
            decisionRemarks: (r['decision_remarks'] as string) ?? null,
            shiftId: (r['shift_id'] as string) ?? null,
            createdAt: new Date(String(r['created_at'])).toISOString(),
          };
        }),
      );
    } catch (err) {
      this.logger.warn(
        `Available shift dates hydration skipped (${err instanceof Error ? err.message : String(err)}).`,
      );
    }

    await this.writeChain;
    this.lastHydratedAt = Date.now();
  }
}
