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
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  getLibraryDateString,
  type AvailableShiftDateDto,
  type CreateAvailableShiftDateDto,
  type CreateShiftApplicationDto,
  type DecideShiftApplicationDto,
  type HoursSummaryDto,
  type ShiftApplicationDto,
  type ShiftDto,
  type UpdateAvailableShiftDateDto,
  type UserProfileDto,
} from '@vits/shared-types';
import { VitsHttpException } from '../../common/api-error';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../../common/auth.guards';
import { FcmPushAdapter } from '../../common/ports';
import { InMemoryApiStore } from '../../repositories/in-memory.store';

function parseTimeMinutes(hhmm: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return -1;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return -1;
  return h * 60 + min;
}

function computeDutyDurationMinutes(startTime: string, endTime: string): number {
  const startMin = parseTimeMinutes(startTime);
  const endMin = parseTimeMinutes(endTime);
  if (startMin === 8 * 60 && endMin === 17 * 60) {
    return 600;
  }
  return Math.max(60, endMin - startMin);
}

@ApiTags('roster')
@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
@ApiBearerAuth()
export class RosterController {
  constructor(
    @Inject(InMemoryApiStore) private readonly store: InMemoryApiStore,
    @Inject(FcmPushAdapter) private readonly notifications: FcmPushAdapter,
  ) {}

  @Get('me/shifts')
  getMyShifts(
    @CurrentUser() user: UserProfileDto,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ): { shifts: ShiftDto[] } {
    const shifts = this.store.shifts.filter((s) => {
      if (s.userId !== user.id) return false;
      if (from && s.shiftDate < from) return false;
      if (to && s.shiftDate > to) return false;
      return true;
    });
    return { shifts };
  }

  @Get('me/hours-summary')
  getMyHoursSummary(@CurrentUser() user: UserProfileDto): HoursSummaryDto {
    const existing = this.store.hoursByUserId.get(user.id);
    if (existing) return existing;
    const storedUser = this.store.findUserById(user.id)?.profile;
    const renderedMinutes = storedUser?.renderedMinutes ?? user.renderedMinutes ?? 0;
    const capHours = this.store.hourCap?.semesterMaxHours || 20;
    return {
      semesterId: this.store.semesters.find((s) => s.isActive)?.id ?? 'sem-2026-1',
      semesterName: '1st Semester AY 2026–2027',
      renderedMinutes,
      weeklyRenderedMinutes: renderedMinutes,
      approvedLeaveMinutes: 0,
      pendingMinutes: 0,
      semesterCapMinutes: capHours * 60,
      weeklyCapMinutes: (this.store.hourCap?.weeklyMaxHours || 12) * 60,
    };
  }

  @Get('oic/section-roster')
  @Roles('oic', 'admin')
  getSectionRoster(
    @CurrentUser() _user: UserProfileDto,
    @Query('date') dateParam?: string,
    @Query('section_id') sectionParam?: string,
  ): { date: string; sectionId: string; sectionName: string; shifts: ShiftDto[] } {
    const date = dateParam ?? getLibraryDateString(new Date(), this.store.config.libraryTimezone);
    const sectionId = sectionParam ?? this.store.sections[0]?.id ?? 'sec-periodicals';
    const shifts = dateParam
      ? this.store.shifts.filter((s) => s.shiftDate === dateParam && s.status !== 'cancelled')
      : this.store.shifts.filter((s) => s.status !== 'cancelled');
    return {
      date,
      sectionId,
      sectionName: 'PLV CEIT Library',
      shifts,
    };
  }

  // =========================================================================
  // Available Shift Dates & Student Shift Self-Requests
  // =========================================================================

  @Get('available-dates')
  listAvailableDates(
    @CurrentUser() user: UserProfileDto,
    @Query('status') statusFilter?: string,
  ): { dates: AvailableShiftDateDto[] } {
    const dates = this.store.availableShiftDates
      .filter((d) => !statusFilter || d.status === statusFilter)
      .map((d) => this.hydrateAvailableDateCounts(d, user))
      .sort((a, b) =>
        a.shiftDate === b.shiftDate
          ? a.startTime.localeCompare(b.startTime)
          : a.shiftDate.localeCompare(b.shiftDate),
      );
    return { dates };
  }

  @Post('available-dates')
  @Roles('admin', 'oic')
  createAvailableDate(
    @CurrentUser() user: UserProfileDto,
    @Body() body: CreateAvailableShiftDateDto,
  ): { date: AvailableShiftDateDto } {
    const requestedSectionId = (body.sectionId ?? '').trim();
    const defaultSectionId =
      this.store.sections.find((s) => s.active)?.id ?? this.store.sections[0]?.id ?? 'sec-periodicals';
    const sectionId = requestedSectionId || defaultSectionId;
    const sec = this.store.sections.find((s) => s.id === sectionId) ?? this.store.sections[0];
    if (!sec) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'No active library configuration found.');
    }

    const shiftDate = (body.shiftDate ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(shiftDate)) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'shiftDate must use YYYY-MM-DD format.');
    }
    const todayIso = getLibraryDateString(new Date(), this.store.config.libraryTimezone);
    if (shiftDate < todayIso) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'Past dates cannot be opened.');
    }
    if (new Date(`${shiftDate}T00:00:00Z`).getUTCDay() === 0) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'Sundays are unavailable for library shifts.',
      );
    }
    if (this.store.availableShiftDates.some((d) => d.shiftDate === shiftDate)) {
      throw new VitsHttpException(
        409,
        'CONFLICT_DUPLICATE',
        'This date is already open for library duty.',
      );
    }

    // Fixed library duty rules: 8:00 AM – 5:00 PM (08:00-17:00), 1 daily batch of up to 6 students
    const startTime = '08:00';
    const endTime = '17:00';
    const slotsTotal = 6;

    const activeSem = this.store.semesters.find((s) => s.isActive) ?? this.store.semesters[0];
    const semesterId = (body.semesterId ?? activeSem?.id ?? 'sem-2026-1').trim();

    const item: AvailableShiftDateDto = {
      id: `avail-${randomUUID().slice(0, 10)}`,
      semesterId,
      sectionId: sec.id,
      sectionName: sec.name,
      shiftDate,
      startTime,
      endTime,
      slotsTotal,
      slotsTaken: 0,
      pendingCount: 0,
      status: 'open',
      notes: body.notes?.trim() || null,
      createdByUserId: user.id,
      createdByName: user.fullName,
      createdAt: new Date().toISOString(),
    };

    this.store.availableShiftDates.push(item);
    this.store.persistence.persistAvailableShiftDate(item);
    this.store.appendAudit(
      user,
      'OPEN_AVAILABLE_SHIFT_DATE',
      'available_shift_date',
      item.id,
      `${sec.name} on ${shiftDate} (${startTime}-${endTime}, ${slotsTotal} slots)`,
    );

    return { date: this.hydrateAvailableDateCounts(item, user) };
  }

  @Patch('available-dates/:id')
  @Roles('admin', 'oic')
  updateAvailableDate(
    @CurrentUser() user: UserProfileDto,
    @Param('id') id: string,
    @Body() body: UpdateAvailableShiftDateDto,
  ): { date: AvailableShiftDateDto } {
    const existing = this.store.availableShiftDates.find((d) => d.id === id);
    if (!existing) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Available shift date not found.');
    }

    if (body.status === 'open' || body.status === 'closed') {
      existing.status = body.status;
    }
    if (body.slotsTotal !== undefined) {
      existing.slotsTotal = 6;
    }
    if (body.endTime !== undefined) {
      const nextEnd = body.endTime.trim();
      const endMins = parseTimeMinutes(nextEnd);
      const startMins = parseTimeMinutes(existing.startTime);
      if (endMins < 8 * 60 || endMins > 17 * 60 || endMins <= startMins) {
        throw new VitsHttpException(
          400,
          'VALIDATION_ERROR',
          'endTime must use HH:mm format between 08:00 and 17:00 and be after start time.',
        );
      }
      existing.endTime = nextEnd;
      const nextDuration = computeDutyDurationMinutes(existing.startTime, nextEnd);
      const affectedShiftIds = new Set<string>();
      for (const app of this.store.shiftApplications) {
        if (app.availableDateId === id) {
          app.endTime = nextEnd;
          if (app.shiftId) affectedShiftIds.add(app.shiftId);
          this.store.persistence.persistShiftApplication(app);
        }
      }
      for (const shift of this.store.shifts) {
        if (
          (shift.status === 'scheduled' || shift.status === 'in_progress') &&
          (affectedShiftIds.has(shift.id) ||
            (shift.sectionId === existing.sectionId && shift.shiftDate === existing.shiftDate))
        ) {
          shift.endsAt = new Date(`${shift.shiftDate}T${nextEnd}:00+08:00`).toISOString();
          shift.durationMinutes = nextDuration;
          shift.version += 1;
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
        }
      }
    }
    if (body.notes !== undefined) {
      existing.notes = body.notes?.trim() || null;
    }

    this.store.persistence.persistAvailableShiftDate(existing);
    this.store.appendAudit(
      user,
      'UPDATE_AVAILABLE_SHIFT_DATE',
      'available_shift_date',
      existing.id,
      `status=${existing.status}, endTime=${existing.endTime}, slotsTotal=${existing.slotsTotal}`,
    );
    return { date: this.hydrateAvailableDateCounts(existing, user) };
  }

  @Delete('available-dates/:id')
  @Roles('admin')
  deleteAvailableDate(
    @CurrentUser() user: UserProfileDto,
    @Param('id') id: string,
  ): { deleted: boolean } {
    const idx = this.store.availableShiftDates.findIndex((d) => d.id === id);
    if (idx === -1) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Available shift date not found.');
    }
    const existing = this.store.availableShiftDates[idx];

    this.store.availableShiftDates.splice(idx, 1);
    const droppedShiftIds = new Set<string>();
    for (let i = this.store.shiftApplications.length - 1; i >= 0; i--) {
      const app = this.store.shiftApplications[i];
      if (app.availableDateId === id || app.shiftDate === existing.shiftDate) {
        if (app.shiftId) droppedShiftIds.add(app.shiftId);
        this.store.shiftApplications.splice(i, 1);
      }
    }
    for (let i = this.store.shifts.length - 1; i >= 0; i--) {
      const shift = this.store.shifts[i];
      if (shift.shiftDate === existing.shiftDate || droppedShiftIds.has(shift.id)) {
        droppedShiftIds.add(shift.id);
        this.store.shifts.splice(i, 1);
        this.store.recordChange(
          'shifts',
          shift.id,
          'delete',
          {},
          shift.version + 1,
          [shift.userId],
          [shift.sectionId],
        );
      }
    }
    for (let i = this.store.attendance.length - 1; i >= 0; i--) {
      if (droppedShiftIds.has(this.store.attendance[i].shiftId)) {
        this.store.attendance.splice(i, 1);
      }
    }
    for (let i = this.store.swapRequests.length - 1; i >= 0; i--) {
      const req = this.store.swapRequests[i];
      if (
        droppedShiftIds.has(req.requesterShiftId) ||
        (req.targetShiftId && droppedShiftIds.has(req.targetShiftId))
      ) {
        this.store.swapRequests.splice(i, 1);
      }
    }
    for (let i = this.store.leaveRequests.length - 1; i >= 0; i--) {
      if (droppedShiftIds.has(this.store.leaveRequests[i].shiftId)) {
        this.store.leaveRequests.splice(i, 1);
      }
    }
    for (let i = this.store.discrepancies.length - 1; i >= 0; i--) {
      const dShiftId = this.store.discrepancies[i].shiftId;
      if (dShiftId && droppedShiftIds.has(dShiftId)) {
        this.store.discrepancies.splice(i, 1);
      }
    }
    this.store.persistence.deleteScheduleDateCascade(
      id,
      existing.shiftDate,
      Array.from(droppedShiftIds),
    );
    this.store.appendAudit(
      user,
      'DELETE_AVAILABLE_SHIFT_DATE',
      'available_shift_date',
      id,
      `${existing.sectionName} ${existing.shiftDate} (droppedShifts=${droppedShiftIds.size})`,
    );
    return { deleted: true };
  }

  @Get('shift-applications')
  listShiftApplications(
    @CurrentUser() user: UserProfileDto,
    @Query('status') statusFilter?: string,
  ): { applications: ShiftApplicationDto[] } {
    const applications = this.store.shiftApplications.filter((a) => {
      if (statusFilter && a.status !== statusFilter) return false;
      if (user.role === 'student') return a.studentUserId === user.id;
      return true;
    });
    return { applications };
  }

  @Post('shift-applications')
  @Roles('student')
  async createShiftApplication(
    @CurrentUser() user: UserProfileDto,
    @Body() body: CreateShiftApplicationDto,
  ): Promise<{ application: ShiftApplicationDto; createdShift: ShiftDto | null }> {
    const avail = this.store.availableShiftDates.find((d) => d.id === body.availableDateId);
    if (!avail) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Available shift date not found.');
    }
    const todayIso = getLibraryDateString(new Date(), this.store.config.libraryTimezone);
    if (avail.shiftDate < todayIso) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'Past dates cannot be scheduled.');
    }
    if (avail.status !== 'open') {
      throw new VitsHttpException(409, 'CONFLICT_STATE_TRANSITION', 'This shift date is closed for requests.');
    }

    const daysUntilShift = Math.floor(
      (new Date(`${avail.shiftDate}T00:00:00Z`).getTime() - new Date(`${todayIso}T00:00:00Z`).getTime()) /
        86_400_000,
    );
    const requiresOicApproval = daysUntilShift > 2;

    const approvedCount = this.countApprovedApplications(avail);
    if (approvedCount >= Math.min(6, avail.slotsTotal || 6)) {
      throw new VitsHttpException(409, 'CONFLICT_STATE_TRANSITION', 'All 6 slots for this daily batch are already filled.');
    }

    const dupApp = this.store.shiftApplications.find(
      (a) =>
        a.availableDateId === avail.id &&
        a.studentUserId === user.id &&
        (a.status === 'pending' || a.status === 'approved'),
    );
    if (dupApp) {
      throw new VitsHttpException(
        409,
        'CONFLICT_DUPLICATE',
        'You have already confirmed or requested this duty date.',
      );
    }

    const overlappingShift = this.store.shifts.find(
      (s) =>
        s.userId === user.id &&
        s.shiftDate === avail.shiftDate &&
        (s.status === 'scheduled' || s.status === 'in_progress'),
    );
    if (overlappingShift) {
      throw new VitsHttpException(
        409,
        'CONFLICT_DUPLICATE',
        'You already have a shift scheduled on that date.',
      );
    }

    // Enforce 20-hour semester duty cap (1200 min) across rendered, upcoming, and pending shifts
    const capMinutes = (this.store.hourCap?.semesterMaxHours || 20) * 60;
    const storedUser = this.store.findUserById(user.id)?.profile;
    const renderedMinutes =
      this.store.hoursByUserId.get(user.id)?.renderedMinutes ??
      storedUser?.renderedMinutes ??
      user.renderedMinutes ??
      0;
    const upcomingMinutes = this.store.shifts
      .filter(
        (s) =>
          s.userId === user.id &&
          s.semesterId === avail.semesterId &&
          (s.status === 'scheduled' || s.status === 'in_progress'),
      )
      .reduce((acc, s) => acc + s.durationMinutes, 0);
    const pendingMinutes = this.store.shiftApplications
      .filter(
        (a) =>
          a.studentUserId === user.id &&
          a.semesterId === avail.semesterId &&
          a.status === 'pending',
      )
      .reduce((acc, a) => acc + computeDutyDurationMinutes(a.startTime, a.endTime), 0);
    const durationMinutes = computeDutyDurationMinutes(avail.startTime, avail.endTime);
    if (renderedMinutes + upcomingMinutes + pendingMinutes + durationMinutes > capMinutes) {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        `Applying exceeds the ${this.store.hourCap?.semesterMaxHours || 20}-hour semester duty cap.`,
      );
    }

    const now = new Date().toISOString();
    const sec = this.store.sections.find((s) => s.id === avail.sectionId);

    if (requiresOicApproval) {
      const application: ShiftApplicationDto = {
        id: `app-${randomUUID().slice(0, 10)}`,
        availableDateId: avail.id,
        semesterId: avail.semesterId,
        sectionId: avail.sectionId,
        sectionName: avail.sectionName,
        shiftDate: avail.shiftDate,
        startTime: avail.startTime,
        endTime: avail.endTime,
        studentUserId: user.id,
        studentName: user.fullName,
        studentUniversityId: user.universityId,
        notes: body.notes?.trim() || null,
        status: 'pending',
        decidedBy: null,
        decidedAt: null,
        decisionRemarks: null,
        shiftId: null,
        createdAt: now,
      };

      this.store.shiftApplications.unshift(application);
      this.store.persistence.persistShiftApplication(application);
      this.store.appendAudit(
        user,
        'REQUEST_AVAILABLE_SHIFT',
        'shift_application',
        application.id,
        `${avail.shiftDate} (${avail.startTime}-${avail.endTime}) pending OIC approval (>2 days ahead)`,
      );

      await this.notifications.notifyUser(
        user.id,
        'Shift Request Pending OIC Approval',
        `Your request for PLV CEIT Library duty on ${avail.shiftDate} (${avail.startTime}–${avail.endTime}) has been sent to an OIC for approval.`,
        { type: 'shift_application_pending', applicationId: application.id },
      );

      for (const u of this.store.users) {
        if (u.profile.role === 'oic' && u.profile.active) {
          void this.notifications.notifyUser(
            u.profile.id,
            'New Shift Approval Request',
            `${user.fullName} requested library duty on ${avail.shiftDate} (${avail.startTime}–${avail.endTime}).`,
            { type: 'shift_application_pending', applicationId: application.id },
          );
        }
      }

      return { application, createdShift: null };
    }

    const createdShift: ShiftDto = {
      id: `shf-${randomUUID().slice(0, 10)}`,
      semesterId: avail.semesterId,
      sectionId: avail.sectionId,
      sectionCode: sec?.code ?? 'LIB',
      sectionName: avail.sectionName,
      location: sec?.location ?? 'PLV CEIT Library',
      userId: user.id,
      userFullName: user.fullName,
      oicName: sec?.oicName ?? 'Duty OIC',
      shiftDate: avail.shiftDate,
      startsAt: new Date(`${avail.shiftDate}T${avail.startTime}:00+08:00`).toISOString(),
      endsAt: new Date(`${avail.shiftDate}T${avail.endTime}:00+08:00`).toISOString(),
      durationMinutes,
      roleInShift: 'student',
      status: 'scheduled',
      attendance: { checkInAt: null, checkOutAt: null, verificationStatus: 'none' },
      signedOffBy: null,
      signedOffAt: null,
      signoffRemarks: null,
      version: 1,
    };

    const application: ShiftApplicationDto = {
      id: `app-${randomUUID().slice(0, 10)}`,
      availableDateId: avail.id,
      semesterId: avail.semesterId,
      sectionId: avail.sectionId,
      sectionName: avail.sectionName,
      shiftDate: avail.shiftDate,
      startTime: avail.startTime,
      endTime: avail.endTime,
      studentUserId: user.id,
      studentName: user.fullName,
      studentUniversityId: user.universityId,
      notes: body.notes?.trim() || null,
      status: 'approved',
      decidedBy: 'VITS Auto-Confirm (FCFS)',
      decidedAt: now,
      decisionRemarks: 'First-come, first-served confirmation',
      shiftId: createdShift.id,
      createdAt: now,
    };

    this.store.shifts.push(createdShift);
    this.store.persistence.persistShift(createdShift);
    this.store.recordChange(
      'shifts',
      createdShift.id,
      'upsert',
      createdShift as unknown as Record<string, unknown>,
      createdShift.version,
      [createdShift.userId],
      [createdShift.sectionId],
    );

    this.store.shiftApplications.unshift(application);
    this.store.persistence.persistShiftApplication(application);
    this.store.appendAudit(
      user,
      'CONFIRM_AVAILABLE_SHIFT',
      'shift_application',
      application.id,
      `${avail.shiftDate} (${avail.startTime}-${avail.endTime}) auto-confirmed FCFS`,
    );

    await this.notifications.notifyUser(
      user.id,
      'Schedule Confirmed',
      `Your PLV CEIT Library duty on ${avail.shiftDate} (${avail.startTime}–${avail.endTime}) is confirmed.`,
      { type: 'shift_confirmed', applicationId: application.id, shiftId: createdShift.id },
    );

    return { application, createdShift };
  }

  @Post('shift-applications/:id/cancel')
  @Roles('student')
  @HttpCode(200)
  cancelShiftApplication(
    @CurrentUser() user: UserProfileDto,
    @Param('id') id: string,
  ): { application: ShiftApplicationDto } {
    const app = this.store.shiftApplications.find((a) => a.id === id);
    if (!app) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Shift application not found.');
    }
    if (app.studentUserId !== user.id) {
      throw new VitsHttpException(403, 'AUTH_INSUFFICIENT_ROLE', 'Cannot cancel another student’s request.');
    }
    if (app.status !== 'pending' && app.status !== 'approved') {
      throw new VitsHttpException(409, 'CONFLICT_STATE_TRANSITION', 'This duty schedule cannot be cancelled.');
    }

    const todayIso = getLibraryDateString(new Date(), this.store.config.libraryTimezone);
    const daysUntilShift = Math.floor(
      (new Date(`${app.shiftDate}T00:00:00Z`).getTime() - new Date(`${todayIso}T00:00:00Z`).getTime()) /
        86_400_000,
    );
    if (daysUntilShift < 2) {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        'Duty locks within 2 days before the scheduled date.',
      );
    }

    const linkedShift = app.shiftId
      ? this.store.shifts.find((s) => s.id === app.shiftId)
      : undefined;
    if (linkedShift?.status === 'in_progress') {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        'Cannot cancel a shift that is currently in progress.',
      );
    }

    app.status = 'cancelled';
    this.store.persistence.persistShiftApplication(app);

    if (linkedShift && linkedShift.status !== 'cancelled') {
      linkedShift.status = 'cancelled';
      linkedShift.version += 1;
      this.store.persistence.persistShift(linkedShift);
      this.store.recordChange(
        'shifts',
        linkedShift.id,
        'upsert',
        linkedShift as unknown as Record<string, unknown>,
        linkedShift.version,
        [linkedShift.userId],
        [linkedShift.sectionId],
      );
    }

    return { application: app };
  }

  @Post('shift-applications/:id/decide')
  @Roles('admin', 'oic')
  @HttpCode(200)
  async decideShiftApplication(
    @CurrentUser() user: UserProfileDto,
    @Param('id') id: string,
    @Body() body: DecideShiftApplicationDto,
  ): Promise<{ application: ShiftApplicationDto; createdShift: ShiftDto | null }> {
    const app = this.store.shiftApplications.find((a) => a.id === id);
    if (!app) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Shift application not found.');
    }
    if (app.studentUserId === user.id) {
      throw new VitsHttpException(403, 'SELF_ACTION_FORBIDDEN', 'Cannot approve or reject your own shift request.');
    }
    if (app.status !== 'pending') {
      throw new VitsHttpException(409, 'CONFLICT_STATE_TRANSITION', 'Application has already been decided.');
    }

    const action = body.action === 'approve' ? 'approve' : 'reject';
    let createdShift: ShiftDto | null = null;

    if (action === 'approve') {
      const avail = this.store.availableShiftDates.find((d) => d.id === app.availableDateId);
      if (!avail) {
        throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Associated shift date no longer exists.');
      }
      const approvedCount = this.countApprovedApplications(avail);
      if (approvedCount >= Math.min(6, avail.slotsTotal || 6)) {
        throw new VitsHttpException(409, 'CONFLICT_STATE_TRANSITION', 'All slots for this shift date are already filled.');
      }

      const sec = this.store.sections.find((s) => s.id === avail.sectionId);
      const durationMinutes = computeDutyDurationMinutes(avail.startTime, avail.endTime);

      createdShift = {
        id: `shf-${randomUUID().slice(0, 10)}`,
        semesterId: avail.semesterId,
        sectionId: avail.sectionId,
        sectionCode: sec?.code ?? 'LIB',
        sectionName: avail.sectionName,
        location: sec?.location ?? 'PLV CEIT Library',
        userId: app.studentUserId,
        userFullName: app.studentName,
        oicName: sec?.oicName ?? user.fullName,
        shiftDate: avail.shiftDate,
        startsAt: new Date(`${avail.shiftDate}T${avail.startTime}:00+08:00`).toISOString(),
        endsAt: new Date(`${avail.shiftDate}T${avail.endTime}:00+08:00`).toISOString(),
        durationMinutes,
        roleInShift: 'student',
        status: 'scheduled',
        attendance: { checkInAt: null, checkOutAt: null, verificationStatus: 'none' },
        signedOffBy: null,
        signedOffAt: null,
        signoffRemarks: null,
        version: 1,
      };

      this.store.shifts.push(createdShift);
      this.store.persistence.persistShift(createdShift);
      this.store.recordChange(
        'shifts',
        createdShift.id,
        'upsert',
        createdShift as unknown as Record<string, unknown>,
        createdShift.version,
        [createdShift.userId],
        [createdShift.sectionId],
      );
      app.shiftId = createdShift.id;
    }

    app.status = action === 'approve' ? 'approved' : 'rejected';
    app.decidedBy = user.fullName;
    app.decidedAt = new Date().toISOString();
    app.decisionRemarks = body.remarks?.trim() || null;

    this.store.persistence.persistShiftApplication(app);
    this.store.appendAudit(
      user,
      action === 'approve' ? 'APPROVE_SHIFT_APPLICATION' : 'REJECT_SHIFT_APPLICATION',
      'shift_application',
      app.id,
      `${app.studentName} — ${app.sectionName} (${app.shiftDate})`,
    );

    await this.notifications.notifyUser(
      app.studentUserId,
      action === 'approve' ? 'Shift Request Approved' : 'Shift Request Declined',
      action === 'approve'
        ? `Your request for ${app.sectionName} on ${app.shiftDate} (${app.startTime}–${app.endTime}) was approved by ${user.fullName}.`
        : `Your request for ${app.sectionName} on ${app.shiftDate} was declined by ${user.fullName}.`,
      { type: 'shift_application_decision', applicationId: app.id, status: app.status },
    );

    return { application: app, createdShift };
  }

  private countApprovedApplications(avail: AvailableShiftDateDto): number {
    const shiftById = new Map(this.store.shifts.map((s) => [s.id, s]));
    const approvedAppsCount = this.store.shiftApplications.filter((a) => {
      if (a.availableDateId !== avail.id || a.status !== 'approved') return false;
      if (a.shiftDate !== avail.shiftDate) return false;
      if (a.shiftId) {
        const linkedShift = shiftById.get(a.shiftId);
        if (linkedShift && (linkedShift.shiftDate !== avail.shiftDate || linkedShift.status === 'cancelled')) {
          return false;
        }
      }
      return true;
    }).length;
    const activeShiftsCount = this.store.shifts.filter(
      (s) => s.shiftDate === avail.shiftDate && s.status !== 'cancelled',
    ).length;
    return Math.max(approvedAppsCount, activeShiftsCount);
  }

  private hydrateAvailableDateCounts(
    d: AvailableShiftDateDto,
    user: UserProfileDto,
  ): AvailableShiftDateDto {
    const slotsTotal = Math.min(6, d.slotsTotal || 6);
    const apps = this.store.shiftApplications.filter(
      (a) => a.availableDateId === d.id && a.shiftDate === d.shiftDate,
    );
    const slotsTaken = this.countApprovedApplications(d);
    const pendingCount = apps.filter((a) => a.status === 'pending').length;
    const myApp =
      user.role === 'student'
        ? apps.find((a) => a.studentUserId === user.id && a.status !== 'cancelled') ?? null
        : null;
    return {
      ...d,
      slotsTotal,
      slotsTaken,
      pendingCount,
      myApplicationId: myApp?.id ?? null,
      myApplicationStatus: myApp?.status ?? null,
    };
  }
}
