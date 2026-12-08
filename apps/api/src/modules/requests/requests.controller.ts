import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Injectable,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type {
  AttachmentMetaDto,
  CancelRequestDto,
  CreateLeaveRequestDto,
  CreateSwapRequestDto,
  DecideRequestDto,
  EndorseRequestDto,
  LeaveRequestDto,
  RequestStatus,
  SwapRequestDto,
  UploadAttachmentRequestDto,
  UserProfileDto,
} from '@vits/shared-types';
import { VitsHttpException } from '../../common/api-error';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../../common/auth.guards';
import { FcmPushAdapter, InMemoryStorageAdapter } from '../../common/ports';
import { InMemoryApiStore } from '../../repositories/in-memory.store';

@Injectable()
export class RequestsService {
  constructor(
    @Inject(InMemoryApiStore) private readonly store: InMemoryApiStore,
    @Inject(InMemoryStorageAdapter) private readonly storage: InMemoryStorageAdapter,
    @Inject(FcmPushAdapter) private readonly push: FcmPushAdapter,
  ) {}

  uploadAttachment(dto: UploadAttachmentRequestDto): AttachmentMetaDto {
    if (!dto?.fileName || !dto?.mimeType || !dto?.contentBase64) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'fileName, mimeType, and contentBase64 are required.',
      );
    }
    return this.storage.putObject({
      fileName: dto.fileName,
      mimeType: dto.mimeType,
      contentBase64: dto.contentBase64,
    });
  }

  async getAttachment(id: string): Promise<{ meta: AttachmentMetaDto; buffer: Buffer }> {
    const found = await this.storage.getObjectAsync(id);
    if (!found) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Attachment not found.');
    }
    return found;
  }

  registerPushToken(userId: string, token: string): { registered: boolean } {
    const clean = token?.trim();
    if (!clean) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'Push token is required.');
    }
    const existing = this.store.pushTokens.get(userId) ?? new Set<string>();
    existing.add(clean);
    this.store.pushTokens.set(userId, existing);
    return { registered: true };
  }

  findSwapPartners(
    q: string | undefined,
    actor: UserProfileDto,
  ): Array<{ id: string; name: string; universityId: string }> {
    const query = (q ?? '').trim().toLowerCase();
    const students = this.store.users
      .map((u) => u.profile)
      .filter((p) => p.role === 'student' && p.active && p.id !== actor.id);

    if (actor.role === 'student') {
      if (!query) return [];
      return students
        .filter((p) => p.fullName.trim().toLowerCase() === query)
        .map((p) => ({ id: p.id, name: p.fullName, universityId: p.universityId }));
    }

    return students
      .filter(
        (p) =>
          !query ||
          p.fullName.toLowerCase().includes(query) ||
          p.universityId.toLowerCase().includes(query),
      )
      .map((p) => ({ id: p.id, name: p.fullName, universityId: p.universityId }));
  }

  createSwapRequest(dto: CreateSwapRequestDto, actor: UserProfileDto): SwapRequestDto {
    if (!dto.requesterShiftId || !dto.targetUserId || !dto.reason?.trim()) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'requesterShiftId, targetUserId, and reason are required.',
      );
    }
    if (dto.targetUserId === actor.id) {
      throw new VitsHttpException(400, 'SELF_ACTION_FORBIDDEN', 'You cannot swap a shift with yourself.');
    }

    const reqShift = this.store.shifts.find(
      (s) => s.id === dto.requesterShiftId && s.userId === actor.id,
    );
    if (!reqShift) {
      throw new VitsHttpException(
        404,
        'RESOURCE_NOT_FOUND',
        'Requester shift not found for current student.',
      );
    }
    if (reqShift.status === 'in_progress') {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        'Cannot request a swap for a shift currently in progress (timed in).',
      );
    }

    const targetUser = this.store.findUserById(dto.targetUserId)?.profile;
    if (!targetUser || targetUser.role !== 'student' || !targetUser.active) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Target student not found or inactive.');
    }

    const targetShift = dto.targetShiftId
      ? this.store.shifts.find((s) => s.id === dto.targetShiftId)
      : undefined;

    if (dto.id) {
      const existing = this.store.swapRequests.find((r) => r.id === dto.id);
      if (existing) return existing;
    }

    const dupSwap = this.store.swapRequests.find(
      (r) =>
        r.requesterUserId === actor.id &&
        r.requesterShiftId === reqShift.id &&
        (r.status === 'draft' || r.status === 'pending_endorsement' || r.status === 'endorsed'),
    );
    if (dupSwap) {
      throw new VitsHttpException(
        409,
        'CONFLICT_DUPLICATE',
        'You already have an active swap request for this shift.',
      );
    }

    const now = new Date().toISOString();
    // Swaps always start in 'draft' so the partner student must agree before OIC endorsement.
    const initialStatus: RequestStatus = 'draft';
    const created: SwapRequestDto = {
      id: dto.id ?? `swp-${randomUUID().slice(0, 8)}`,
      kind: 'swap',
      semesterId: reqShift.semesterId,
      sectionId: reqShift.sectionId,
      sectionName: reqShift.sectionName,
      requesterUserId: actor.id,
      requesterName: actor.fullName,
      requesterShiftId: reqShift.id,
      requesterShiftLabel: `${reqShift.shiftDate} • ${reqShift.sectionName}`,
      targetUserId: targetUser.id,
      targetUserName: targetUser.fullName,
      targetShiftId: targetShift?.id ?? null,
      targetShiftLabel: targetShift ? `${targetShift.shiftDate} • ${targetShift.sectionName}` : null,
      reason: dto.reason.trim(),
      status: initialStatus,
      endorsedBy: null,
      endorsedAt: null,
      decidedBy: null,
      decidedAt: null,
      decisionRemarks: null,
      createdAt: now,
      events: [
        {
          id: `ev-${randomUUID().slice(0, 8)}`,
          actorName: actor.fullName,
          actorRole: actor.role,
          fromStatus: null,
          toStatus: initialStatus,
          remarks: 'Awaiting partner student agreement.',
          createdAt: now,
        },
      ],
      version: 1,
    };

    this.store.swapRequests.unshift(created);
    this.store.appendAudit(actor, 'request.swap_created', 'swap_request', created.id, created.reason);
    this.recordRequestChange('swap_requests', created);

    void this.push.notifyUser(
      targetUser.id,
      'Shift Swap Request',
      `${actor.fullName} requested to swap their ${reqShift.shiftDate} duty shift with you.`,
      { requestId: created.id, kind: 'swap' },
    );

    return created;
  }

  createLeaveRequest(dto: CreateLeaveRequestDto, actor: UserProfileDto): LeaveRequestDto {
    if (!dto.shiftId || !dto.reason?.trim()) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'shiftId and reason are required.');
    }
    const shift = this.store.shifts.find((s) => s.id === dto.shiftId && s.userId === actor.id);
    if (!shift) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Shift not found for current student.');
    }
    if (shift.status === 'in_progress') {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        'Cannot request leave for a shift currently in progress (timed in).',
      );
    }

    if (dto.id) {
      const existing = this.store.leaveRequests.find((r) => r.id === dto.id);
      if (existing) return existing;
    }

    const dupLeave = this.store.leaveRequests.find(
      (r) =>
        r.requesterUserId === actor.id &&
        r.shiftId === shift.id &&
        (r.status === 'pending_endorsement' || r.status === 'endorsed'),
    );
    if (dupLeave) {
      throw new VitsHttpException(
        409,
        'CONFLICT_DUPLICATE',
        'You already have an active leave request for this shift.',
      );
    }

    const now = new Date().toISOString();
    const initialStatus: RequestStatus = 'pending_endorsement';
    const created: LeaveRequestDto = {
      id: dto.id ?? `lve-${randomUUID().slice(0, 8)}`,
      kind: 'leave',
      semesterId: shift.semesterId,
      sectionId: shift.sectionId,
      sectionName: shift.sectionName,
      requesterUserId: actor.id,
      requesterName: actor.fullName,
      shiftId: shift.id,
      shiftLabel: `${shift.shiftDate} • PLV CEIT Library`,
      leaveType: dto.leaveType ?? 'academic',
      reason: dto.reason.trim(),
      attachments: Array.isArray(dto.attachments) ? dto.attachments : [],
      status: initialStatus,
      endorsedBy: null,
      endorsedAt: null,
      decidedBy: null,
      decidedAt: null,
      decisionRemarks: null,
      createdAt: now,
      events: [
        {
          id: `ev-${randomUUID().slice(0, 8)}`,
          actorName: actor.fullName,
          actorRole: actor.role,
          fromStatus: null,
          toStatus: initialStatus,
          remarks: 'Submitted for OIC endorsement and Admin approval.',
          createdAt: now,
        },
      ],
      version: 1,
    };

    this.store.leaveRequests.unshift(created);
    this.store.appendAudit(actor, 'request.leave_submitted', 'leave_request', created.id, created.reason);
    this.recordRequestChange('leave_requests', created);

    void this.push.notifyUser(
      actor.id,
      'Leave Request Submitted',
      `Your leave request for ${shift.shiftDate} was submitted and awaits OIC endorsement and Admin approval.`,
      { requestId: created.id, kind: 'leave', shiftDate: shift.shiftDate },
    );
    this.notifySectionOics(
      shift.sectionId,
      'New Leave Request',
      `${actor.fullName} submitted a ${created.leaveType} leave request for ${shift.shiftDate}.`,
      { requestId: created.id, kind: 'leave' },
    );

    return created;
  }

  listMine(actor: UserProfileDto): {
    swapRequests: SwapRequestDto[];
    leaveRequests: LeaveRequestDto[];
  } {
    if (actor.role === 'admin') {
      return {
        swapRequests: this.store.swapRequests,
        leaveRequests: this.store.leaveRequests,
      };
    }
    if (actor.role === 'oic') {
      return {
        swapRequests: this.store.swapRequests,
        leaveRequests: this.store.leaveRequests,
      };
    }
    return {
      swapRequests: this.store.swapRequests.filter(
        (r) => r.requesterUserId === actor.id || r.targetUserId === actor.id,
      ),
      leaveRequests: this.store.leaveRequests.filter((r) => r.requesterUserId === actor.id),
    };
  }

  cancelRequest(
    id: string,
    dto: CancelRequestDto,
    actor: UserProfileDto,
  ): SwapRequestDto | LeaveRequestDto {
    const target = this.findRequestOrThrow(id, dto.requestKind);
    if (target.requesterUserId !== actor.id) {
      throw new VitsHttpException(
        403,
        'AUTH_INSUFFICIENT_ROLE',
        'Only the requesting student can cancel this request.',
      );
    }
    if (target.status !== 'draft' && target.status !== 'pending_endorsement') {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        `Cannot cancel a request in "${target.status}" state.`,
      );
    }

    const now = new Date().toISOString();
    const prev = target.status;
    target.status = 'cancelled';
    target.version += 1;
    target.events.push({
      id: `ev-${randomUUID().slice(0, 8)}`,
      actorName: actor.fullName,
      actorRole: actor.role,
      fromStatus: prev,
      toStatus: 'cancelled',
      remarks: dto.reason?.trim() || 'Cancelled by requester.',
      createdAt: now,
    });

    this.store.appendAudit(actor, 'request.cancelled', `${target.kind}_request`, target.id, dto.reason ?? '');
    this.recordRequestChange(target.kind === 'swap' ? 'swap_requests' : 'leave_requests', target);
    return target;
  }

  respondToSwap(
    id: string,
    dto: { action: 'agree' | 'decline'; remarks?: string },
    actor: UserProfileDto,
  ): SwapRequestDto {
    const target = this.findRequestOrThrow(id, 'swap');
    if (target.kind !== 'swap') {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'Only swap requests require partner agreement.');
    }
    if (target.targetUserId !== actor.id) {
      throw new VitsHttpException(
        403,
        'AUTH_INSUFFICIENT_ROLE',
        'Only the target swap partner can respond to this request.',
      );
    }
    if (target.status !== 'draft') {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        `Partner response already recorded (currently "${target.status}").`,
      );
    }

    const agree = dto.action === 'agree';
    const nextStatus: RequestStatus = agree ? 'pending_endorsement' : 'rejected';
    const now = new Date().toISOString();
    target.status = nextStatus;
    target.version += 1;
    target.events.push({
      id: `ev-${randomUUID().slice(0, 8)}`,
      actorName: actor.fullName,
      actorRole: actor.role,
      fromStatus: 'draft',
      toStatus: nextStatus,
      remarks:
        dto.remarks?.trim() ||
        (agree ? 'Partner student agreed to swap.' : 'Partner student declined swap.'),
      createdAt: now,
    });

    this.store.appendAudit(
      actor,
      agree ? 'request.swap_agreed' : 'request.swap_declined',
      'swap_request',
      target.id,
      dto.remarks?.trim() || '',
    );
    this.recordRequestChange('swap_requests', target);

    void this.push.notifyUser(
      target.requesterUserId,
      agree ? 'Swap Partner Agreed' : 'Swap Partner Declined',
      agree
        ? `${actor.fullName} agreed to your shift swap request. Waiting for OIC endorsement.`
        : `${actor.fullName} declined your shift swap request.`,
      { requestId: target.id, status: nextStatus },
    );
    if (agree) {
      this.notifySectionOics(
        target.sectionId,
        'Swap Ready for Endorsement',
        `${target.requesterName} and ${actor.fullName} both agreed to swap shifts.`,
        { requestId: target.id, kind: 'swap' },
      );
    }
    return target;
  }

  endorseRequest(
    id: string,
    dto: EndorseRequestDto,
    actor: UserProfileDto,
  ): SwapRequestDto | LeaveRequestDto {
    if (actor.role !== 'oic') {
      throw new VitsHttpException(403, 'AUTH_INSUFFICIENT_ROLE', 'Only OICs can endorse requests.');
    }
    const target = this.findRequestOrThrow(id, dto.requestKind);
    if (target.requesterUserId === actor.id) {
      throw new VitsHttpException(403, 'SELF_ACTION_FORBIDDEN', 'You cannot endorse your own request.');
    }
    if (target.status !== 'pending_endorsement') {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        `Request must be pending_endorsement to endorse/decline (currently "${target.status}").`,
      );
    }

    const nextStatus: RequestStatus = dto.action === 'endorse' ? 'endorsed' : 'rejected';
    const now = new Date().toISOString();
    const prev = target.status;
    target.status = nextStatus;
    target.endorsedBy = actor.fullName;
    target.endorsedAt = now;
    if (nextStatus === 'rejected') {
      target.decidedBy = actor.fullName;
      target.decidedAt = now;
      target.decisionRemarks = dto.remarks?.trim() || 'Declined by OIC.';
    }
    target.version += 1;
    target.events.push({
      id: `ev-${randomUUID().slice(0, 8)}`,
      actorName: actor.fullName,
      actorRole: actor.role,
      fromStatus: prev,
      toStatus: nextStatus,
      remarks: dto.remarks?.trim() || null,
      createdAt: now,
    });

    this.store.appendAudit(
      actor,
      `request.${nextStatus}`,
      `${target.kind}_request`,
      target.id,
      dto.remarks?.trim() || '',
    );
    this.recordRequestChange(target.kind === 'swap' ? 'swap_requests' : 'leave_requests', target);

    void this.push.notifyUser(
      target.requesterUserId,
      nextStatus === 'endorsed' ? 'Request Endorsed' : 'Request Declined',
      `Your ${target.kind} request (${target.sectionName}) was ${nextStatus} by ${actor.fullName}.`,
      { requestId: target.id, status: nextStatus },
    );

    return target;
  }

  decideRequest(
    id: string,
    dto: DecideRequestDto,
    admin: UserProfileDto,
  ): SwapRequestDto | LeaveRequestDto {
    if (admin.role !== 'admin') {
      throw new VitsHttpException(403, 'AUTH_INSUFFICIENT_ROLE', 'Only admins can make final decisions.');
    }
    const target = this.findRequestOrThrow(id, dto.requestKind);
    if (target.status !== 'endorsed') {
      throw new VitsHttpException(
        409,
        'CONFLICT_STATE_TRANSITION',
        `Request must be endorsed before admin decision (currently "${target.status}").`,
      );
    }

    const now = new Date().toISOString();
    const prev = target.status;
    target.status = dto.decision;
    target.decidedBy = admin.fullName;
    target.decidedAt = now;
    target.decisionRemarks = dto.remarks?.trim() || null;
    target.version += 1;
    target.events.push({
      id: `ev-${randomUUID().slice(0, 8)}`,
      actorName: admin.fullName,
      actorRole: 'admin',
      fromStatus: prev,
      toStatus: dto.decision,
      remarks: target.decisionRemarks,
      createdAt: now,
    });

    if (dto.decision === 'approved' && target.kind === 'swap') {
      const reqShift = this.store.shifts.find((s) => s.id === target.requesterShiftId);
      const partner = this.store.findUserById(target.targetUserId)?.profile;
      if (reqShift && partner) {
        reqShift.userId = partner.id;
        reqShift.userFullName = partner.fullName;
        reqShift.version += 1;
        this.store.persistence.persistShift(reqShift);
        this.store.recordChange(
          'shifts',
          reqShift.id,
          'upsert',
          reqShift as unknown as Record<string, unknown>,
          reqShift.version,
          [target.requesterUserId, partner.id],
          [reqShift.sectionId],
        );
      }
    } else if (dto.decision === 'approved' && target.kind === 'leave') {
      const leaveShift = this.store.shifts.find((s) => s.id === target.shiftId);
      if (leaveShift && leaveShift.status !== 'cancelled') {
        leaveShift.status = 'cancelled';
        leaveShift.version += 1;
        this.store.persistence.persistShift(leaveShift);
        this.store.recordChange(
          'shifts',
          leaveShift.id,
          'upsert',
          leaveShift as unknown as Record<string, unknown>,
          leaveShift.version,
          [leaveShift.userId],
          [leaveShift.sectionId],
        );
      }
      const matchingApp = this.store.shiftApplications.find(
        (a) =>
          (a.status === 'approved' || a.status === 'pending') &&
          (a.shiftId === target.shiftId ||
            (leaveShift && a.studentUserId === target.requesterUserId && a.shiftDate === leaveShift.shiftDate)),
      );
      if (matchingApp) {
        matchingApp.status = 'cancelled';
        this.store.persistence.persistShiftApplication(matchingApp);
      }
    }

    this.store.appendAudit(
      admin,
      `request.${dto.decision}`,
      `${target.kind}_request`,
      target.id,
      target.decisionRemarks ?? '',
    );
    this.recordRequestChange(target.kind === 'swap' ? 'swap_requests' : 'leave_requests', target);

    void this.push.notifyUser(
      target.requesterUserId,
      dto.decision === 'approved' ? 'Request Approved' : 'Request Rejected',
      `Your ${target.kind} request (${target.sectionName}) was ${dto.decision} by Admin ${admin.fullName}.`,
      { requestId: target.id, status: dto.decision },
    );

    return target;
  }

  private findRequestOrThrow(id: string, kind?: string): SwapRequestDto | LeaveRequestDto {
    if (kind === 'swap') {
      const swap = this.store.swapRequests.find((r) => r.id === id);
      if (!swap) throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Swap request not found.');
      return swap;
    }
    if (kind === 'leave') {
      const leave = this.store.leaveRequests.find((r) => r.id === id);
      if (!leave) throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Leave request not found.');
      return leave;
    }
    const target =
      this.store.swapRequests.find((r) => r.id === id) ??
      this.store.leaveRequests.find((r) => r.id === id);
    if (!target) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Request not found.');
    }
    return target;
  }

  private recordRequestChange(
    table: 'swap_requests' | 'leave_requests',
    req: SwapRequestDto | LeaveRequestDto,
  ): void {
    if (req.kind === 'swap') {
      this.store.persistence.persistSwapRequest(req);
    } else {
      this.store.persistence.persistLeaveRequest(req);
    }
    const userIds =
      req.kind === 'swap' ? [req.requesterUserId, req.targetUserId] : [req.requesterUserId];
    this.store.recordChange(
      table,
      req.id,
      'upsert',
      req as unknown as Record<string, unknown>,
      req.version,
      userIds,
      [req.sectionId],
    );
  }

  private notifySectionOics(
    _sectionId: string,
    title: string,
    body: string,
    data: Record<string, string>,
  ): void {
    for (const u of this.store.users) {
      if (u.profile.role === 'oic' && u.profile.active) {
        void this.push.notifyUser(u.profile.id, title, body, data);
      }
    }
  }
}

@ApiTags('requests')
@ApiBearerAuth()
@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
export class RequestsController {
  constructor(@Inject(RequestsService) private readonly requests: RequestsService) {}

  @Post('swap-requests')
  @Roles('student')
  createSwap(@Body() body: CreateSwapRequestDto, @CurrentUser() user: UserProfileDto): SwapRequestDto {
    return this.requests.createSwapRequest(body, user);
  }

  @Post('leave-requests')
  @Roles('student')
  createLeave(@Body() body: CreateLeaveRequestDto, @CurrentUser() user: UserProfileDto): LeaveRequestDto {
    return this.requests.createLeaveRequest(body, user);
  }

  @Get('requests/swap-partners')
  @Roles('student', 'oic', 'admin')
  swapPartners(
    @Query('q') q: string | undefined,
    @CurrentUser() user: UserProfileDto,
  ): { partners: Array<{ id: string; name: string; universityId: string }> } {
    return { partners: this.requests.findSwapPartners(q, user) };
  }

  @Get('requests/mine')
  @Roles('student', 'oic', 'admin')
  listMine(@CurrentUser() user: UserProfileDto) {
    return this.requests.listMine(user);
  }

  @Patch('requests/:id/respond')
  @Roles('student')
  respondToSwap(
    @Param('id') id: string,
    @Body() body: { action: 'agree' | 'decline'; remarks?: string },
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.requests.respondToSwap(id, body, user);
  }

  @Patch('requests/:id/cancel')
  @Roles('student')
  cancel(
    @Param('id') id: string,
    @Body() body: CancelRequestDto,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.requests.cancelRequest(id, body, user);
  }

  @Patch('requests/:id/endorse')
  @Roles('oic')
  endorse(
    @Param('id') id: string,
    @Body() body: EndorseRequestDto,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.requests.endorseRequest(id, body, user);
  }

  @Post('attachments')
  @HttpCode(201)
  @Roles('student', 'oic', 'admin')
  uploadAttachment(@Body() body: UploadAttachmentRequestDto): AttachmentMetaDto {
    return this.requests.uploadAttachment(body);
  }

  @Get('attachments/:id/download')
  @Roles('student', 'oic', 'admin')
  async downloadAttachment(
    @Param('id') id: string,
    @Res()
    res: {
      setHeader(name: string, value: string): unknown;
      send(body: Buffer): unknown;
    },
  ): Promise<void> {
    const { meta, buffer } = await this.requests.getAttachment(id);
    const safeFileName = meta.fileName.replace(/["\r\n]/g, '_');
    res.setHeader('Content-Type', meta.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${safeFileName}"`);
    res.send(buffer);
  }

  @Post('devices/push-token')
  @HttpCode(200)
  @Roles('student', 'oic', 'admin')
  registerPushToken(
    @Body() body: { token: string },
    @CurrentUser() user: UserProfileDto,
  ): { registered: boolean } {
    return this.requests.registerPushToken(user.id, body?.token);
  }
}
