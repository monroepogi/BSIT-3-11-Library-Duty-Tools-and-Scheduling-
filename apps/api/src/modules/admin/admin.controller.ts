import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  ALLOWED_DEPARTMENTS,
  getLibraryDateString,
  type BulkCsvImportResultDto,
  type ComplianceExportResponseDto,
  type ComplianceReportDto,
  type CreateScheduleTemplateDto,
  type CreateSectionDto,
  type CreateSemesterDto,
  type CreateUserDto,
  type CreateUserResponseDto,
  type CsvImportRowDto,
  type DecideRequestDto,
  type DiscrepancyDto,
  type GeneratedCredentialDto,
  type HourCapDto,
  type LeaveRequestDto,
  type PublishScheduleResultDto,
  type ResolveDiscrepancyDto,
  type ScheduleTemplateDto,
  type SectionDto,
  type SemesterDto,
  type ShiftDto,
  type SwapRequestDto,
  type SyncBatchDto,
  type UpdateUserDto,
  type UserProfileDto,
  type UserRole,
} from '@vits/shared-types';
import { VitsHttpException } from '../../common/api-error';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../../common/auth.guards';
import { generateTempPassword, hashPasswordArgon2id } from '../../common/password.util';
import { InMemoryStorageAdapter } from '../../common/ports';
import { generateComplianceCsv, generateCompliancePdf } from '../../common/report-export.util';
import { DualDatabaseHealth, DualSupabaseService } from '../../database/dual-supabase.service';
import { InMemoryApiStore } from '../../repositories/in-memory.store';
import { RequestsService } from '../requests/requests.controller';

const ID_FORMAT_REGEX = /^[0-9-]+$/;
const ALLOWED_DEPARTMENT_SET = new Set<string>(ALLOWED_DEPARTMENTS);

function normalizeAllowedDepartment(raw: string | undefined, role: UserRole): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return role === 'admin' ? 'PLV CEIT Library Administration' : 'BS Information Technology';
  }
  if (!ALLOWED_DEPARTMENT_SET.has(trimmed)) {
    throw new VitsHttpException(
      400,
      'VALIDATION_ERROR',
      `Department must be one of: ${ALLOWED_DEPARTMENTS.join(', ')}.`,
    );
  }
  return trimmed;
}

const VALID_DAYS_OF_WEEK: Readonly<Record<string, ScheduleTemplateDto['dayOfWeek']>> = {
  mon: 'Mon',
  monday: 'Mon',
  tue: 'Tue',
  tuesday: 'Tue',
  wed: 'Wed',
  wednesday: 'Wed',
  thu: 'Thu',
  thursday: 'Thu',
  fri: 'Fri',
  friday: 'Fri',
  sat: 'Sat',
  saturday: 'Sat',
};

@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
export class AdminController {
  constructor(
    @Inject(InMemoryApiStore) private readonly store: InMemoryApiStore,
    @Inject(InMemoryStorageAdapter) private readonly storage: InMemoryStorageAdapter,
    @Inject(DualSupabaseService) private readonly dualDb: DualSupabaseService,
  ) {}

  @Get('users')
  listUsers(): { users: UserProfileDto[] } {
    return {
      users: this.store.users.map((u) => ({
        ...u.profile,
        renderedMinutes:
          this.store.hoursByUserId.get(u.profile.id)?.renderedMinutes ??
          u.profile.renderedMinutes ??
          0,
      })),
    };
  }

  @Post('users')
  createUser(@Body() body: CreateUserDto): CreateUserResponseDto {
    const email = (body.email ?? '').trim().toLowerCase();
    const universityId = (body.universityId ?? '').trim();
    if (!email || !body.fullName?.trim() || !universityId) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'universityId, fullName, and email are required.');
    }
    if (!ID_FORMAT_REGEX.test(universityId)) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'University ID may only contain numbers and hyphens (-).',
      );
    }
    if (this.store.findUserByEmail(email)) {
      throw new VitsHttpException(409, 'CONFLICT_DUPLICATE', `User with email ${email} already exists.`);
    }
    if (
      this.store.users.some(
        (u) => u.profile.universityId.toLowerCase() === universityId.toLowerCase(),
      )
    ) {
      throw new VitsHttpException(
        409,
        'CONFLICT_DUPLICATE',
        `User with university ID ${universityId} already exists.`,
      );
    }
    const sectionIds = body.sectionIds ?? [];
    const role = body.role ?? 'student';
    const department = normalizeAllowedDepartment(body.department, role);
    const profile: UserProfileDto = {
      id: `usr-${randomUUID().slice(0, 8)}`,
      universityId: body.universityId.trim(),
      email,
      fullName: body.fullName.trim(),
      role,
      department,
      active: true,
      sectionIds,
      sectionNames: sectionIds.map((id) => this.store.getSectionName(id)),
    };
    const rawPassword = body.password?.trim() || generateTempPassword();
    const userRec = {
      profile,
      passwordHash: hashPasswordArgon2id(rawPassword),
    };
    this.store.users.push(userRec);
    this.store.persistence.persistUser(userRec);
    return {
      ...profile,
      generatedPassword: rawPassword,
    };
  }

  @Patch('users/:id')
  updateUser(
    @Param('id') id: string,
    @Body() body: UpdateUserDto,
    @CurrentUser() admin: UserProfileDto,
  ): CreateUserResponseDto {
    const record = this.store.findUserById(id);
    if (!record) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'User not found.');
    }
    if (body.universityId !== undefined) {
      const uid = body.universityId.trim();
      if (!uid) {
        throw new VitsHttpException(400, 'VALIDATION_ERROR', 'universityId cannot be empty.');
      }
      if (!ID_FORMAT_REGEX.test(uid)) {
        throw new VitsHttpException(
          400,
          'VALIDATION_ERROR',
          'University ID may only contain numbers and hyphens (-).',
        );
      }
      const existingUid = this.store.users.find(
        (u) => u.profile.universityId.toLowerCase() === uid.toLowerCase() && u.profile.id !== id,
      );
      if (existingUid) {
        throw new VitsHttpException(
          409,
          'CONFLICT_DUPLICATE',
          `User with university ID ${uid} already exists.`,
        );
      }
      record.profile.universityId = uid;
    }
    if (body.email !== undefined) {
      const nextEmail = body.email.trim().toLowerCase();
      if (!nextEmail) {
        throw new VitsHttpException(400, 'VALIDATION_ERROR', 'email cannot be empty.');
      }
      const existing = this.store.findUserByEmail(nextEmail);
      if (existing && existing.profile.id !== id) {
        throw new VitsHttpException(409, 'CONFLICT_DUPLICATE', `User with email ${nextEmail} already exists.`);
      }
      record.profile.email = nextEmail;
    }
    if (body.fullName !== undefined) {
      const nextName = body.fullName.trim();
      record.profile.fullName = nextName;
      for (const shift of this.store.shifts) {
        if (shift.userId === id) {
          shift.userFullName = nextName;
          this.store.persistence.persistShift(shift);
        }
      }
    }
    if (body.role !== undefined) record.profile.role = body.role;
    if (body.department !== undefined) {
      record.profile.department = normalizeAllowedDepartment(body.department, record.profile.role);
    }
    if (body.active !== undefined) record.profile.active = body.active;
    if (body.sectionIds !== undefined) {
      record.profile.sectionIds = body.sectionIds;
      record.profile.sectionNames = body.sectionIds.map((s) => this.store.getSectionName(s));
    }
    if (body.renderedMinutes !== undefined) {
      const parsedMinutes = Number(body.renderedMinutes);
      if (!Number.isFinite(parsedMinutes) || parsedMinutes < 0 || parsedMinutes > 1200) {
        throw new VitsHttpException(
          400,
          'VALIDATION_ERROR',
          'renderedMinutes must be between 0 and 1200 (20 hours max).',
        );
      }
      const mins = Math.round(parsedMinutes);
      record.profile.renderedMinutes = mins;
      const activeSem =
        this.store.semesters.find((s) => s.isActive) ?? this.store.semesters[0];
      const existingHours = this.store.hoursByUserId.get(id);
      this.store.hoursByUserId.set(id, {
        semesterId: existingHours?.semesterId ?? activeSem?.id ?? 'sem-2026-1',
        semesterName: existingHours?.semesterName ?? activeSem?.name ?? '1st Semester AY 2026–2027',
        renderedMinutes: mins,
        weeklyRenderedMinutes: existingHours?.weeklyRenderedMinutes ?? mins,
        approvedLeaveMinutes: existingHours?.approvedLeaveMinutes ?? 0,
        pendingMinutes: existingHours?.pendingMinutes ?? 0,
        semesterCapMinutes: (this.store.hourCap.semesterMaxHours || 20) * 60,
        weeklyCapMinutes: (this.store.hourCap.weeklyMaxHours || 12) * 60,
      });
      this.store.appendAudit(
        admin,
        'user.rendered_hours_updated',
        'user',
        id,
        `Updated rendered minutes for ${record.profile.fullName} to ${mins}.`,
      );
    }
    let generatedPassword: string | undefined;
    if (body.newPassword !== undefined && body.newPassword.trim().length > 0) {
      const nextPass = body.newPassword.trim();
      if (nextPass.length < 6) {
        throw new VitsHttpException(
          400,
          'VALIDATION_ERROR',
          'New password must be at least 6 characters long.',
        );
      }
      record.passwordHash = hashPasswordArgon2id(nextPass);
      this.store.appendAudit(
        admin,
        'user.password_updated',
        'user',
        id,
        `Updated password for ${record.profile.fullName}.`,
      );
    } else if (body.resetPassword) {
      generatedPassword = generateTempPassword();
      record.passwordHash = hashPasswordArgon2id(generatedPassword);
    }
    this.store.persistence.persistUser(record);
    return {
      ...record.profile,
      renderedMinutes:
        this.store.hoursByUserId.get(id)?.renderedMinutes ??
        record.profile.renderedMinutes ??
        0,
      ...(generatedPassword ? { generatedPassword } : {}),
    };
  }

  @Post('users/import')
  @HttpCode(200)
  importUsers(@Body() body: { rows?: CsvImportRowDto[] }): BulkCsvImportResultDto {
    const rows = Array.isArray(body?.rows) ? body.rows : [];
    const createdUsers: UserProfileDto[] = [];
    const rowErrors: Array<{ rowNumber: number; error: string }> = [];
    const credentials: GeneratedCredentialDto[] = [];

    for (const row of rows) {
      if (row.errors && row.errors.length > 0) {
        rowErrors.push({ rowNumber: row.rowNumber, error: row.errors.join('; ') });
        continue;
      }
      const email = row.email.trim().toLowerCase();
      const universityId = row.universityId.trim();
      if (!ID_FORMAT_REGEX.test(universityId)) {
        rowErrors.push({
          rowNumber: row.rowNumber,
          error: 'University ID may only contain numbers and hyphens (-).',
        });
        continue;
      }
      if (this.store.findUserByEmail(email)) {
        rowErrors.push({ rowNumber: row.rowNumber, error: `Duplicate email: ${email}` });
        continue;
      }
      if (
        this.store.users.some(
          (u) => u.profile.universityId.toLowerCase() === universityId.toLowerCase(),
        )
      ) {
        rowErrors.push({ rowNumber: row.rowNumber, error: `Duplicate university ID: ${universityId}` });
        continue;
      }
      const role = (row.role.toLowerCase() as UserRole) || 'student';
      const dept = row.department.trim();
      if (!ALLOWED_DEPARTMENT_SET.has(dept)) {
        rowErrors.push({
          rowNumber: row.rowNumber,
          error: `Invalid department "${dept}". Allowed: ${ALLOWED_DEPARTMENTS.join(', ')}`,
        });
        continue;
      }
      const profile: UserProfileDto = {
        id: `usr-${randomUUID().slice(0, 8)}`,
        universityId: row.universityId.trim(),
        email,
        fullName: row.fullName.trim(),
        role,
        department: dept,
        active: true,
        sectionIds: ['sec-periodicals'],
        sectionNames: [this.store.getSectionName('sec-periodicals')],
      };
      const generatedPassword = generateTempPassword();
      const userRec = { profile, passwordHash: hashPasswordArgon2id(generatedPassword) };
      this.store.users.push(userRec);
      this.store.persistence.persistUser(userRec);
      createdUsers.push(profile);
      credentials.push({
        userId: profile.id,
        universityId: profile.universityId,
        email: profile.email,
        fullName: profile.fullName,
        role: profile.role,
        generatedPassword,
      });
    }

    return {
      importedCount: createdUsers.length,
      skippedCount: rowErrors.length,
      createdUsers,
      rowErrors,
      credentials,
    };
  }

  @Get('semesters')
  listSemesters(): { semesters: SemesterDto[] } {
    return { semesters: this.store.semesters };
  }

  @Post('semesters')
  createSemester(@Body() body: CreateSemesterDto): SemesterDto {
    if (!body.name?.trim() || !body.startDate || !body.endDate) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'name, startDate, and endDate are required.');
    }
    if (body.isActive) {
      for (const sem of this.store.semesters) {
        sem.isActive = false;
        this.store.persistence.persistSemester(sem);
      }
    }
    const created: SemesterDto = {
      id: `sem-${randomUUID().slice(0, 8)}`,
      name: body.name.trim(),
      startDate: body.startDate,
      endDate: body.endDate,
      isActive: Boolean(body.isActive),
      publishedShiftsCount: 0,
    };
    this.store.semesters.unshift(created);
    this.store.persistence.persistSemester(created);
    return created;
  }

  @Patch('semesters/:id/activate')
  activateSemester(@Param('id') id: string): SemesterDto {
    const target = this.store.semesters.find((s) => s.id === id);
    if (!target) throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Semester not found.');
    for (const sem of this.store.semesters) {
      sem.isActive = sem.id === id;
      this.store.persistence.persistSemester(sem);
    }
    return target;
  }

  @Get('hour-caps')
  getHourCaps(): HourCapDto {
    return this.store.hourCap;
  }

  @Put('hour-caps')
  updateHourCaps(@Body() body: Partial<HourCapDto>): HourCapDto {
    this.store.hourCap = {
      ...this.store.hourCap,
      ...(body.weeklyMaxHours !== undefined ? { weeklyMaxHours: Number(body.weeklyMaxHours) } : {}),
      ...(body.semesterRequiredHours !== undefined
        ? { semesterRequiredHours: Number(body.semesterRequiredHours) }
        : {}),
      ...(body.semesterMaxHours !== undefined ? { semesterMaxHours: Number(body.semesterMaxHours) } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.store.persistence.persistHourCap(this.store.hourCap);
    return this.store.hourCap;
  }

  @Get('sections')
  listSections(): { sections: SectionDto[] } {
    return { sections: this.store.sections };
  }

  @Post('sections')
  createSection(@Body() body: CreateSectionDto): SectionDto {
    if (!body.code?.trim() || !body.name?.trim()) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'code and name are required.');
    }
    const oic = body.oicUserId ? this.store.findUserById(body.oicUserId)?.profile : undefined;
    const section: SectionDto = {
      id: `sec-${randomUUID().slice(0, 8)}`,
      code: body.code.trim().toUpperCase(),
      name: body.name.trim(),
      location: body.location?.trim() || 'PLV CEIT Library',
      oicUserId: oic?.id ?? null,
      oicName: oic?.fullName ?? null,
      memberCount: 0,
      active: true,
    };
    this.store.sections.push(section);
    this.store.persistence.persistSection(section);
    return section;
  }

  @Get('schedule-templates')
  listScheduleTemplates(): { templates: ScheduleTemplateDto[] } {
    return { templates: this.store.scheduleTemplates };
  }

  @Post('schedule-templates')
  createScheduleTemplate(@Body() body: CreateScheduleTemplateDto): ScheduleTemplateDto {
    const dayKey = String(body.dayOfWeek ?? '').trim().toLowerCase();
    const normalizedDay = VALID_DAYS_OF_WEEK[dayKey];
    if (!normalizedDay) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'dayOfWeek must be Mon, Tue, Wed, Thu, Fri, or Sat (Sundays are closed).',
      );
    }
    const sec = this.store.sections.find((s) => s.id === body.sectionId);
    const created: ScheduleTemplateDto = {
      id: `tpl-${randomUUID().slice(0, 8)}`,
      semesterId: body.semesterId || 'sem-2026-1',
      sectionId: body.sectionId,
      sectionName: sec?.name ?? this.store.getSectionName(body.sectionId),
      dayOfWeek: normalizedDay,
      startTime: body.startTime,
      endTime: body.endTime,
      slotsRequired: Number(body.slotsRequired) || 1,
      assignedStudentNames: [],
    };
    this.store.scheduleTemplates.push(created);
    this.store.persistence.persistScheduleTemplate(created);
    return created;
  }

  @Delete('schedule-templates/:id')
  deleteScheduleTemplate(@Param('id') id: string): { deleted: boolean } {
    const idx = this.store.scheduleTemplates.findIndex((t) => t.id === id);
    if (idx === -1) throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Schedule template not found.');
    this.store.scheduleTemplates.splice(idx, 1);
    this.store.persistence.deleteScheduleTemplate(id);
    return { deleted: true };
  }

  @Post('schedule/publish')
  @HttpCode(200)
  publishSchedule(
    @Body() body: { semesterId?: string },
    @CurrentUser() admin: UserProfileDto,
  ): PublishScheduleResultDto {
    const semesterId = body?.semesterId || this.store.semesters.find((s) => s.isActive)?.id || 'sem-2026-1';
    const sem = this.store.semesters.find((s) => s.id === semesterId);
    const activeStudents = this.store.users
      .map((u) => u.profile)
      .filter((u) => u.role === 'student' && u.active);

    const baseDate = getLibraryDateString(
      new Date(Date.now() + 2 * 86_400_000),
      this.store.config.libraryTimezone,
    );
    let generatedShiftsCount = 0;

    for (const tpl of this.store.scheduleTemplates.filter((t) => t.semesterId === semesterId)) {
      const candidates = activeStudents.filter((u) => u.sectionIds.includes(tpl.sectionId));
      const assignees = (candidates.length > 0 ? candidates : activeStudents).slice(
        0,
        Math.max(1, tpl.slotsRequired),
      );
      const sec = this.store.sections.find((s) => s.id === tpl.sectionId);

      for (const student of assignees) {
        const shift: ShiftDto = {
          id: `shf-pub-${randomUUID().slice(0, 8)}`,
          semesterId,
          sectionId: tpl.sectionId,
          sectionCode: sec?.code ?? 'LIB',
          sectionName: tpl.sectionName,
          location: sec?.location ?? 'PLV CEIT Library',
          userId: student.id,
          userFullName: student.fullName,
          oicName: sec?.oicName ?? 'Carlo Reyes',
          shiftDate: baseDate,
          startsAt: new Date(`${baseDate}T${tpl.startTime}:00+08:00`).toISOString(),
          endsAt: new Date(`${baseDate}T${tpl.endTime}:00+08:00`).toISOString(),
          durationMinutes: 240,
          roleInShift: 'student',
          status: 'scheduled',
          attendance: { checkInAt: null, checkOutAt: null, verificationStatus: 'none' },
          signedOffBy: null,
          signedOffAt: null,
          signoffRemarks: null,
          version: 1,
        };
        this.store.shifts.push(shift);
        this.store.persistence.persistShift(shift);
        this.store.recordChange(
          'shifts',
          shift.id,
          'upsert',
          shift as unknown as Record<string, unknown>,
          shift.version,
          [shift.userId],
          [shift.sectionId],
        );
        generatedShiftsCount += 1;
      }
    }

    if (sem) {
      sem.publishedShiftsCount += generatedShiftsCount;
      this.store.persistence.persistSemester(sem);
    }
    this.store.appendAudit(
      admin,
      'schedule.published',
      'semester',
      semesterId,
      `Generated ${generatedShiftsCount} shifts.`,
    );

    return {
      semesterId,
      generatedShiftsCount,
      publishedAt: new Date().toISOString(),
    };
  }

  @Get('requests')
  listRequests(
    @Query('status') status?: string,
  ): { swapRequests: SwapRequestDto[]; leaveRequests: LeaveRequestDto[] } {
    const filter = status && status !== 'all' ? status : null;
    return {
      swapRequests: filter
        ? this.store.swapRequests.filter((r) => r.status === filter)
        : this.store.swapRequests,
      leaveRequests: filter
        ? this.store.leaveRequests.filter((r) => r.status === filter)
        : this.store.leaveRequests,
    };
  }

  @Get('sync-batches')
  listSyncBatches(): { batches: SyncBatchDto[] } {
    const batches: SyncBatchDto[] = this.store.syncBatches.map((b) => {
      const user = this.store.findUserById(b.userId)?.profile;
      return {
        id: b.id,
        deviceId: b.deviceId,
        userId: b.userId,
        userName: user?.fullName ?? b.userId,
        userRole: user?.role ?? 'oic',
        receivedAt: b.receivedAt,
        appliedCount: b.appliedCount,
        duplicateCount: b.duplicateCount,
        rejectedCount: b.rejectedCount,
        ops: b.ops ?? [],
      };
    });
    return { batches };
  }

  @Get('discrepancies')
  listDiscrepancies(): { discrepancies: DiscrepancyDto[] } {
    const discrepancies: DiscrepancyDto[] = this.store.discrepancies.map((d) => {
      const user = this.store.findUserById(d.userId)?.profile;
      const shift = d.shiftId ? this.store.shifts.find((s) => s.id === d.shiftId) : undefined;
      const shiftUser = shift ? this.store.findUserById(shift.userId)?.profile : undefined;
      return {
        id: d.id,
        type: d.type,
        severity: d.severity,
        studentName: shiftUser?.fullName ?? user?.fullName ?? d.userId,
        oicName: d.oicName ?? 'Carlo Reyes',
        sectionName: d.sectionName ?? shift?.sectionName ?? 'Periodicals & Serials',
        occurredAt: d.occurredAt,
        summary: d.summary,
        status: d.status ?? 'open',
        resolutionNotes: d.resolutionNotes ?? null,
        resolvedBy: d.resolvedBy ?? null,
        resolvedAt: d.resolvedAt ?? null,
      };
    });
    return { discrepancies };
  }

  @Patch('discrepancies/:id/resolve')
  resolveDiscrepancy(
    @Param('id') id: string,
    @Body() body: ResolveDiscrepancyDto,
    @CurrentUser() admin: UserProfileDto,
  ): DiscrepancyDto {
    const rec = this.store.discrepancies.find((d) => d.id === id);
    if (!rec) throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Discrepancy not found.');
    rec.status = 'resolved';
    rec.resolutionNotes = body.resolutionNotes?.trim() || 'Resolved by Admin.';
    rec.resolvedBy = admin.fullName;
    rec.resolvedAt = new Date().toISOString();
    this.store.persistence.persistDiscrepancy(rec);
    const user = this.store.findUserById(rec.userId)?.profile;
    const shift = rec.shiftId ? this.store.shifts.find((s) => s.id === rec.shiftId) : undefined;
    const shiftUser = shift ? this.store.findUserById(shift.userId)?.profile : undefined;
    return {
      id: rec.id,
      type: rec.type,
      severity: rec.severity,
      studentName: shiftUser?.fullName ?? user?.fullName ?? rec.userId,
      oicName: rec.oicName ?? 'Carlo Reyes',
      sectionName: rec.sectionName ?? shift?.sectionName ?? 'Periodicals & Serials',
      occurredAt: rec.occurredAt,
      summary: rec.summary,
      status: 'resolved',
      resolutionNotes: rec.resolutionNotes,
      resolvedBy: rec.resolvedBy,
      resolvedAt: rec.resolvedAt,
    };
  }

  @Get('reports/compliance')
  getComplianceReport(
    @CurrentUser() admin: UserProfileDto,
    @Query('semester') semesterId?: string,
    @Query('format') format?: string,
  ): ComplianceReportDto | ComplianceExportResponseDto {
    const activeSem =
      (semesterId ? this.store.semesters.find((s) => s.id === semesterId) : undefined) ??
      this.store.semesters.find((s) => s.isActive) ??
      this.store.semesters[0];
    const students = this.store.users.filter((u) => u.profile.role === 'student' && u.profile.active);
    let totalRenderedMinutes = 0;
    for (const s of students) {
      totalRenderedMinutes += this.store.hoursByUserId.get(s.profile.id)?.renderedMinutes ?? 0;
    }
    const totalRenderedHours = Math.round((totalRenderedMinutes / 60) * 10) / 10;
    const targetPerStudent = this.store.hourCap.semesterRequiredHours || 20;
    const averageCompletionPct =
      students.length > 0
        ? Math.min(100, Math.round((totalRenderedHours / (students.length * targetPerStudent)) * 100))
        : 0;

    const openDiscrepancies = this.store.discrepancies.filter((d) => (d.status ?? 'open') === 'open');
    const pendingRequestsCount =
      this.store.swapRequests.filter((r) => r.status === 'endorsed' || r.status === 'pending_endorsement')
        .length +
      this.store.leaveRequests.filter((r) => r.status === 'endorsed' || r.status === 'pending_endorsement')
        .length;

    const sections = this.store.sections.map((sec) => {
      const secStudents = students.filter((u) => u.profile.sectionIds.includes(sec.id));
      const secMinutes = secStudents.reduce(
        (acc, u) => acc + (this.store.hoursByUserId.get(u.profile.id)?.renderedMinutes ?? 0),
        0,
      );
      const renderedHours = Math.round((secMinutes / 60) * 10) / 10;
      const targetHours = Math.max(1, secStudents.length) * targetPerStudent;
      return {
        sectionId: sec.id,
        sectionName: sec.name,
        activeStudents: secStudents.length,
        renderedHours,
        targetHours,
        completionPct: Math.min(100, Math.round((renderedHours / targetHours) * 100)),
        openDiscrepancies: openDiscrepancies.filter((d) => d.sectionName === sec.name).length,
      };
    });

    const report: ComplianceReportDto = {
      semesterId: activeSem?.id ?? 'sem-2026-1',
      semesterName: activeSem?.name ?? '1st Semester AY 2026–2027',
      generatedAt: new Date().toISOString(),
      totalStudents: students.length,
      totalRenderedHours,
      averageCompletionPct,
      pendingRequestsCount,
      openDiscrepanciesCount: openDiscrepancies.length,
      attendanceBreakdown: {
        verified: this.store.shifts.filter((s) => s.attendance.verificationStatus === 'verified').length,
        pending: this.store.shifts.filter(
          (s) =>
            s.attendance.verificationStatus === 'none' ||
            s.attendance.verificationStatus === 'pending_sync',
        ).length,
        missed: this.store.shifts.filter((s) => s.status === 'missed').length,
        flagged: openDiscrepancies.length,
      },
      sections,
    };

    const normalizedFormat = format?.trim().toLowerCase();
    if (normalizedFormat === 'csv' || normalizedFormat === 'pdf') {
      const fileName = `vits-compliance-${report.semesterId}.${normalizedFormat}`;
      const mimeType = normalizedFormat === 'csv' ? 'text/csv' : 'application/pdf';
      const buffer =
        normalizedFormat === 'csv'
          ? Buffer.from(generateComplianceCsv(report), 'utf8')
          : generateCompliancePdf(report);

      const stored = this.storage.putReportObject({ fileName, mimeType, buffer });
      this.store.appendAudit(
        admin,
        `report.exported_${normalizedFormat}`,
        'compliance_report',
        stored.id,
        `${fileName} (${stored.sizeBytes} bytes)`,
      );

      return {
        fileName: stored.fileName,
        mimeType,
        sizeBytes: stored.sizeBytes,
        storageId: stored.id,
        downloadUrl: `/v1/admin/reports/exports/${stored.id}/download`,
        contentBase64: buffer.toString('base64'),
      };
    }

    return report;
  }

  @Get('reports/exports/:id/download')
  downloadReportExport(@Param('id') id: string): ComplianceExportResponseDto {
    const found = this.storage.getObject(id);
    if (!found) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Export artifact not found.');
    }
    const mimeType = found.meta.mimeType === 'text/csv' ? 'text/csv' : 'application/pdf';
    return {
      fileName: found.meta.fileName,
      mimeType,
      sizeBytes: found.meta.sizeBytes,
      storageId: found.meta.id,
      downloadUrl: `/v1/admin/reports/exports/${found.meta.id}/download`,
      contentBase64: found.buffer.toString('base64'),
    };
  }

  @Get('database/health')
  getDatabaseHealth(): Promise<DualDatabaseHealth> {
    return this.dualDb.checkHealth();
  }

  @Post('database/failover')
  @HttpCode(200)
  async triggerDatabaseFailover(
    @Body() body: { target?: 'primary' | 'backup' },
    @CurrentUser() admin: UserProfileDto,
  ): Promise<DualDatabaseHealth> {
    const nextTarget =
      body?.target ?? (this.dualDb.getActiveTarget() === 'primary' ? 'backup' : 'primary');
    if (nextTarget !== 'primary' && nextTarget !== 'backup') {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'target must be "primary" or "backup".');
    }
    try {
      this.dualDb.switchActiveDb(nextTarget);
    } catch (err) {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        err instanceof Error ? err.message : 'Unable to switch database target.',
      );
    }
    this.store.appendAudit(
      admin,
      'database.failover',
      'database',
      nextTarget,
      `Switched active database target to ${nextTarget}.`,
    );
    return this.dualDb.checkHealth();
  }

  @Post('database/simulate-primary')
  @HttpCode(200)
  async simulatePrimaryOutage(
    @Body() body: { disabled?: boolean },
    @CurrentUser() admin: UserProfileDto,
  ): Promise<DualDatabaseHealth> {
    const disabled = Boolean(body?.disabled);
    this.dualDb.setPrimarySimulatedDown(disabled);

    if (disabled && this.dualDb.isConfigured()) {
      try {
        await this.dualDb.query('SELECT 1 AS failover_check');
      } catch {
        // Primary failed and auto-failover may be disabled or backup unconfigured; reflected in checkHealth()
      }
    } else if (!disabled && this.dualDb.isConfigured()) {
      try {
        this.dualDb.switchActiveDb('primary');
      } catch {
        // Primary not configured; keep current target
      }
    }

    this.store.appendAudit(
      admin,
      'database.simulate_primary',
      'database',
      disabled ? 'disabled' : 'enabled',
      disabled
        ? 'Manually disabled Primary database to test failover to Backup.'
        : 'Re-enabled Primary database.',
    );
    return this.dualDb.checkHealth();
  }
}

@ApiTags('requests')
@ApiBearerAuth()
@Controller('requests')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AdminRequestDecisionController {
  constructor(@Inject(RequestsService) private readonly requests: RequestsService) {}

  @Patch(':id/decision')
  @Roles('admin')
  decide(
    @Param('id') id: string,
    @Body() body: DecideRequestDto,
    @CurrentUser() admin: UserProfileDto,
  ): SwapRequestDto | LeaveRequestDto {
    return this.requests.decideRequest(id, body, admin);
  }
}
