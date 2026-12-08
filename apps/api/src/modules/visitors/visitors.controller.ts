import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Injectable,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  getLibraryDateString,
  type BaggageRecordDto,
  type CheckoutVisitorDto,
  type CreateBaggageDto,
  type CreatePaperLoanDto,
  type CreateVisitorLogDto,
  type PaperLoanDto,
  type ReturnBaggageDto,
  type ReturnPaperLoanDto,
  type SoftDeleteEntryDto,
  type UserProfileDto,
  type VisitorLogDto,
  type VisitorLogSummaryDto,
} from '@vits/shared-types';
import { VitsHttpException } from '../../common/api-error';
import { CurrentUser, JwtAuthGuard, Roles, RolesGuard } from '../../common/auth.guards';
import { InMemoryApiStore } from '../../repositories/in-memory.store';

@Injectable()
export class VisitorsService {
  constructor(@Inject(InMemoryApiStore) private readonly store: InMemoryApiStore) {}

  private today(): string {
    return getLibraryDateString(new Date(), this.store.config.libraryTimezone);
  }

  private assertCanReadHistoryOrDeleted(actor: UserProfileDto, includeDeleted: boolean): void {
    if (includeDeleted && actor.role === 'student') {
      throw new VitsHttpException(
        403,
        'AUTH_INSUFFICIENT_ROLE',
        'Students cannot view soft-deleted visitor log entries.',
      );
    }
  }

  private assertPrivilegedEditor(actor: UserProfileDto): void {
    if (actor.role !== 'oic' && actor.role !== 'admin') {
      throw new VitsHttpException(
        403,
        'AUTH_INSUFFICIENT_ROLE',
        'Only OIC or Admin can edit or remove visitor log records.',
      );
    }
  }

  // ===== Visitors =====

  listVisitors(actor: UserProfileDto, date?: string, includeDeleted = false): VisitorLogDto[] {
    this.assertCanReadHistoryOrDeleted(actor, includeDeleted);
    const today = this.today();
    return this.store.visitors.filter((v) => {
      if (!includeDeleted && v.deletedAt !== null) return false;
      if (actor.role === 'student') {
        return v.logDate === today;
      }
      if (date && v.logDate !== date) return false;
      return true;
    });
  }

  createVisitor(dto: CreateVisitorLogDto, actor: UserProfileDto): VisitorLogDto {
    if (!dto.visitorName?.trim() || !dto.purpose?.trim()) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'visitorName and purpose are required.');
    }
    const cleanVisitorId = dto.visitorIdNumber?.trim() || null;
    if (cleanVisitorId && !/^[0-9-]+$/.test(cleanVisitorId)) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'ID number may only contain numbers and hyphens (-).',
      );
    }
    if (dto.id) {
      const existing = this.store.visitors.find((v) => v.id === dto.id);
      if (existing) return existing;
    }

    const sectionId = dto.sectionId || actor.sectionIds[0] || 'sec-periodicals';
    const now = new Date().toISOString();
    const record: VisitorLogDto = {
      id: dto.id ?? `vis-${randomUUID().slice(0, 8)}`,
      sectionId,
      sectionName: this.store.getSectionName(sectionId),
      recordedByUserId: actor.id,
      recordedByName: actor.fullName,
      visitorName: dto.visitorName.trim(),
      visitorIdNumber: cleanVisitorId,
      affiliation: dto.affiliation ?? 'university_student',
      collegeOrOrg: dto.collegeOrOrg?.trim() || null,
      purpose: dto.purpose.trim(),
      logDate: this.today(),
      checkedInAt: now,
      checkedOutAt: null,
      notes: dto.notes?.trim() || null,
      deletedAt: null,
      deletedByUserId: null,
      deletedByName: null,
      deleteReason: null,
      version: 1,
    };
    this.store.visitors.unshift(record);
    this.store.persistence.persistVisitor(record);
    this.store.appendAudit(actor, 'visitor.checkin', 'visitor', record.id, record.visitorName);
    this.store.recordChange(
      'visitors',
      record.id,
      'upsert',
      record as unknown as Record<string, unknown>,
      record.version,
      [actor.id],
      [record.sectionId],
    );
    return record;
  }

  checkoutVisitor(id: string, dto: CheckoutVisitorDto, actor: UserProfileDto): VisitorLogDto {
    const rec = this.store.visitors.find((v) => v.id === id);
    if (!rec || rec.deletedAt) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Visitor record not found.');
    }
    rec.checkedOutAt = dto?.checkedOutAt ?? new Date().toISOString();
    if (dto?.notes !== undefined) rec.notes = dto.notes.trim() || rec.notes;
    rec.version += 1;
    this.store.persistence.persistVisitor(rec);
    this.store.appendAudit(actor, 'visitor.checkout', 'visitor', rec.id, rec.visitorName);
    this.store.recordChange(
      'visitors',
      rec.id,
      'upsert',
      rec as unknown as Record<string, unknown>,
      rec.version,
      [rec.recordedByUserId],
      [rec.sectionId],
    );
    return rec;
  }

  updateVisitor(
    id: string,
    dto: Partial<CreateVisitorLogDto>,
    actor: UserProfileDto,
  ): VisitorLogDto {
    this.assertPrivilegedEditor(actor);
    const rec = this.store.visitors.find((v) => v.id === id);
    if (!rec || rec.deletedAt) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Visitor record not found.');
    }
    if (dto.visitorName !== undefined) rec.visitorName = dto.visitorName.trim();
    if (dto.purpose !== undefined) rec.purpose = dto.purpose.trim();
    if (dto.notes !== undefined) rec.notes = dto.notes.trim() || null;
    if (dto.affiliation !== undefined) rec.affiliation = dto.affiliation;
    rec.version += 1;
    this.store.persistence.persistVisitor(rec);
    this.store.appendAudit(actor, 'visitor.update', 'visitor', rec.id, rec.visitorName);
    this.store.recordChange(
      'visitors',
      rec.id,
      'upsert',
      rec as unknown as Record<string, unknown>,
      rec.version,
      [rec.recordedByUserId],
      [rec.sectionId],
    );
    return rec;
  }

  softDeleteVisitor(id: string, dto: SoftDeleteEntryDto, actor: UserProfileDto): VisitorLogDto {
    this.assertPrivilegedEditor(actor);
    const reason = dto?.reason?.trim();
    if (!reason) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'A deletion reason is required.');
    }
    const rec = this.store.visitors.find((v) => v.id === id);
    if (!rec) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Visitor record not found.');
    }
    rec.deletedAt = new Date().toISOString();
    rec.deletedByUserId = actor.id;
    rec.deletedByName = actor.fullName;
    rec.deleteReason = reason;
    rec.version += 1;
    this.store.persistence.persistVisitor(rec);
    this.store.appendAudit(actor, 'visitor.remove', 'visitor', rec.id, reason);
    this.store.recordChange(
      'visitors',
      rec.id,
      'delete',
      rec as unknown as Record<string, unknown>,
      rec.version,
      [rec.recordedByUserId],
      [rec.sectionId],
    );
    return rec;
  }

  // ===== Baggage =====

  listBaggage(actor: UserProfileDto, date?: string, includeDeleted = false): BaggageRecordDto[] {
    this.assertCanReadHistoryOrDeleted(actor, includeDeleted);
    const today = this.today();
    return this.store.baggage.filter((b) => {
      if (!includeDeleted && b.deletedAt !== null) return false;
      if (actor.role === 'student') {
        return b.logDate === today;
      }
      if (date && b.logDate !== date) return false;
      return true;
    });
  }

  createBaggage(dto: CreateBaggageDto, actor: UserProfileDto): BaggageRecordDto {
    if (!dto.ownerName?.trim() || !dto.lockerOrClaimTag?.trim()) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'ownerName and lockerOrClaimTag are required.',
      );
    }
    const cleanOwnerId = dto.ownerIdNumber?.trim();
    if (cleanOwnerId && cleanOwnerId !== 'N/A' && !/^[0-9-]+$/.test(cleanOwnerId)) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'ID number may only contain numbers and hyphens (-).',
      );
    }
    if (dto.id) {
      const existing = this.store.baggage.find((b) => b.id === dto.id);
      if (existing) return existing;
    }

    const sectionId = dto.sectionId || actor.sectionIds[0] || 'sec-periodicals';
    const record: BaggageRecordDto = {
      id: dto.id ?? `bag-${randomUUID().slice(0, 8)}`,
      sectionId,
      sectionName: this.store.getSectionName(sectionId),
      visitorLogId: null,
      ownerName: dto.ownerName.trim(),
      ownerIdNumber: cleanOwnerId || 'N/A',
      lockerOrClaimTag: dto.lockerOrClaimTag.trim(),
      itemDescription: dto.itemDescription?.trim() || null,
      status: 'deposited',
      logDate: this.today(),
      depositedAt: new Date().toISOString(),
      receivedByName: actor.fullName,
      returnedAt: null,
      notes: dto.notes?.trim() || null,
      deletedAt: null,
      deletedByUserId: null,
      deletedByName: null,
      deleteReason: null,
      version: 1,
    };
    this.store.baggage.unshift(record);
    this.store.persistence.persistBaggage(record);
    this.store.appendAudit(actor, 'baggage.deposit', 'baggage', record.id, record.lockerOrClaimTag);
    this.store.recordChange(
      'baggage',
      record.id,
      'upsert',
      record as unknown as Record<string, unknown>,
      record.version,
      [actor.id],
      [record.sectionId],
    );
    return record;
  }

  returnBaggage(id: string, dto: ReturnBaggageDto, actor: UserProfileDto): BaggageRecordDto {
    const rec = this.store.baggage.find((b) => b.id === id);
    if (!rec || rec.deletedAt) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Baggage record not found.');
    }
    rec.status = 'returned';
    rec.returnedAt = dto?.returnedAt ?? new Date().toISOString();
    if (dto?.notes !== undefined) rec.notes = dto.notes.trim() || rec.notes;
    rec.version += 1;
    this.store.persistence.persistBaggage(rec);
    this.store.appendAudit(actor, 'baggage.return', 'baggage', rec.id, rec.lockerOrClaimTag);
    this.store.recordChange(
      'baggage',
      rec.id,
      'upsert',
      rec as unknown as Record<string, unknown>,
      rec.version,
      null,
      [rec.sectionId],
    );
    return rec;
  }

  updateBaggage(id: string, dto: Partial<CreateBaggageDto>, actor: UserProfileDto): BaggageRecordDto {
    this.assertPrivilegedEditor(actor);
    const rec = this.store.baggage.find((b) => b.id === id);
    if (!rec || rec.deletedAt) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Baggage record not found.');
    }
    if (dto.ownerName !== undefined) rec.ownerName = dto.ownerName.trim();
    if (dto.lockerOrClaimTag !== undefined) rec.lockerOrClaimTag = dto.lockerOrClaimTag.trim();
    if (dto.itemDescription !== undefined) rec.itemDescription = dto.itemDescription.trim() || null;
    rec.version += 1;
    this.store.persistence.persistBaggage(rec);
    this.store.appendAudit(actor, 'baggage.update', 'baggage', rec.id, rec.lockerOrClaimTag);
    this.store.recordChange(
      'baggage',
      rec.id,
      'upsert',
      rec as unknown as Record<string, unknown>,
      rec.version,
      null,
      [rec.sectionId],
    );
    return rec;
  }

  softDeleteBaggage(id: string, dto: SoftDeleteEntryDto, actor: UserProfileDto): BaggageRecordDto {
    this.assertPrivilegedEditor(actor);
    const reason = dto?.reason?.trim();
    if (!reason) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'A deletion reason is required.');
    }
    const rec = this.store.baggage.find((b) => b.id === id);
    if (!rec) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Baggage record not found.');
    }
    rec.deletedAt = new Date().toISOString();
    rec.deletedByUserId = actor.id;
    rec.deletedByName = actor.fullName;
    rec.deleteReason = reason;
    rec.version += 1;
    this.store.persistence.persistBaggage(rec);
    this.store.appendAudit(actor, 'baggage.remove', 'baggage', rec.id, reason);
    this.store.recordChange(
      'baggage',
      rec.id,
      'delete',
      rec as unknown as Record<string, unknown>,
      rec.version,
      null,
      [rec.sectionId],
    );
    return rec;
  }

  // ===== Papers Borrowed =====

  listPaperLoans(actor: UserProfileDto, date?: string, includeDeleted = false): PaperLoanDto[] {
    this.assertCanReadHistoryOrDeleted(actor, includeDeleted);
    const today = this.today();
    return this.store.paperLoans.filter((p) => {
      if (!includeDeleted && p.deletedAt !== null) return false;
      if (actor.role === 'student') {
        return p.logDate === today;
      }
      if (date && p.logDate !== date) return false;
      return true;
    });
  }

  createPaperLoan(dto: CreatePaperLoanDto, actor: UserProfileDto): PaperLoanDto {
    if (!dto.paperTitle?.trim() || !dto.borrowerName?.trim()) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'paperTitle and borrowerName are required.',
      );
    }
    const cleanBorrowerId = dto.borrowerIdNumber?.trim();
    if (cleanBorrowerId && cleanBorrowerId !== 'N/A' && !/^[0-9-]+$/.test(cleanBorrowerId)) {
      throw new VitsHttpException(
        400,
        'VALIDATION_ERROR',
        'ID number may only contain numbers and hyphens (-).',
      );
    }
    if (dto.id) {
      const existing = this.store.paperLoans.find((p) => p.id === dto.id);
      if (existing) return existing;
    }

    const sectionId = dto.sectionId || actor.sectionIds[0] || 'sec-reserve';
    const record: PaperLoanDto = {
      id: dto.id ?? `pap-${randomUUID().slice(0, 8)}`,
      sectionId,
      sectionName: this.store.getSectionName(sectionId),
      paperCode: dto.paperCode?.trim() || `REF-${Date.now().toString().slice(-4)}`,
      paperTitle: dto.paperTitle.trim(),
      paperAuthors: dto.paperAuthors?.trim() || null,
      paperType: dto.paperType ?? 'thesis',
      borrowerName: dto.borrowerName.trim(),
      borrowerIdNumber: cleanBorrowerId || 'N/A',
      borrowerDepartment: dto.borrowerDepartment?.trim() || null,
      collateralIdType: dto.collateralIdType?.trim() || null,
      status: 'borrowed',
      logDate: this.today(),
      borrowedAt: new Date().toISOString(),
      issuedByName: actor.fullName,
      returnedAt: null,
      returnConditionNotes: null,
      deletedAt: null,
      deletedByUserId: null,
      deletedByName: null,
      deleteReason: null,
      version: 1,
    };
    this.store.paperLoans.unshift(record);
    this.store.persistence.persistPaperLoan(record);
    this.store.appendAudit(actor, 'paper_loan.borrow', 'paper_loan', record.id, record.paperTitle);
    this.store.recordChange(
      'paper_loans',
      record.id,
      'upsert',
      record as unknown as Record<string, unknown>,
      record.version,
      [actor.id],
      [record.sectionId],
    );
    return record;
  }

  returnPaperLoan(id: string, dto: ReturnPaperLoanDto, actor: UserProfileDto): PaperLoanDto {
    const rec = this.store.paperLoans.find((p) => p.id === id);
    if (!rec || rec.deletedAt) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Paper loan record not found.');
    }
    rec.status = 'returned';
    rec.returnedAt = dto?.returnedAt ?? new Date().toISOString();
    rec.returnConditionNotes = dto?.returnConditionNotes?.trim() || rec.returnConditionNotes;
    rec.version += 1;
    this.store.persistence.persistPaperLoan(rec);
    this.store.appendAudit(actor, 'paper_loan.return', 'paper_loan', rec.id, rec.paperTitle);
    this.store.recordChange(
      'paper_loans',
      rec.id,
      'upsert',
      rec as unknown as Record<string, unknown>,
      rec.version,
      null,
      [rec.sectionId],
    );
    return rec;
  }

  updatePaperLoan(id: string, dto: Partial<CreatePaperLoanDto>, actor: UserProfileDto): PaperLoanDto {
    this.assertPrivilegedEditor(actor);
    const rec = this.store.paperLoans.find((p) => p.id === id);
    if (!rec || rec.deletedAt) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Paper loan record not found.');
    }
    if (dto.paperTitle !== undefined) rec.paperTitle = dto.paperTitle.trim();
    if (dto.borrowerName !== undefined) rec.borrowerName = dto.borrowerName.trim();
    if (dto.paperCode !== undefined) rec.paperCode = dto.paperCode.trim();
    rec.version += 1;
    this.store.persistence.persistPaperLoan(rec);
    this.store.appendAudit(actor, 'paper_loan.update', 'paper_loan', rec.id, rec.paperTitle);
    this.store.recordChange(
      'paper_loans',
      rec.id,
      'upsert',
      rec as unknown as Record<string, unknown>,
      rec.version,
      null,
      [rec.sectionId],
    );
    return rec;
  }

  softDeletePaperLoan(id: string, dto: SoftDeleteEntryDto, actor: UserProfileDto): PaperLoanDto {
    this.assertPrivilegedEditor(actor);
    const reason = dto?.reason?.trim();
    if (!reason) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'A deletion reason is required.');
    }
    const rec = this.store.paperLoans.find((p) => p.id === id);
    if (!rec) {
      throw new VitsHttpException(404, 'RESOURCE_NOT_FOUND', 'Paper loan record not found.');
    }
    rec.deletedAt = new Date().toISOString();
    rec.deletedByUserId = actor.id;
    rec.deletedByName = actor.fullName;
    rec.deleteReason = reason;
    rec.version += 1;
    this.store.persistence.persistPaperLoan(rec);
    this.store.appendAudit(actor, 'paper_loan.remove', 'paper_loan', rec.id, reason);
    this.store.recordChange(
      'paper_loans',
      rec.id,
      'delete',
      rec as unknown as Record<string, unknown>,
      rec.version,
      null,
      [rec.sectionId],
    );
    return rec;
  }

  // ===== Daily Summary =====

  getSummary(actor: UserProfileDto, date?: string, sectionId?: string): VisitorLogSummaryDto {
    const targetDate = date || this.today();
    const targetSection = sectionId || actor.sectionIds[0] || 'sec-periodicals';
    const vis = this.store.visitors.filter(
      (v) => v.deletedAt === null && v.logDate === targetDate && (!sectionId || v.sectionId === sectionId),
    );
    const bag = this.store.baggage.filter(
      (b) => b.deletedAt === null && b.logDate === targetDate && (!sectionId || b.sectionId === sectionId),
    );
    const pap = this.store.paperLoans.filter(
      (p) => p.deletedAt === null && p.logDate === targetDate && (!sectionId || p.sectionId === sectionId),
    );
    return {
      date: targetDate,
      sectionId: targetSection,
      visitorsTotal: vis.length,
      visitorsCurrentlyInside: vis.filter((v) => v.checkedOutAt === null).length,
      baggageDepositedActive: bag.filter((b) => b.status === 'deposited').length,
      baggageReturned: bag.filter((b) => b.status === 'returned').length,
      papersBorrowedActive: pap.filter((p) => p.status !== 'returned').length,
      papersReturned: pap.filter((p) => p.status === 'returned').length,
    };
  }
}

@ApiTags('visitors')
@ApiBearerAuth()
@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
export class VisitorsController {
  constructor(@Inject(VisitorsService) private readonly visitors: VisitorsService) {}

  @Get('visitors')
  @Roles('student', 'oic', 'admin')
  listVisitors(
    @CurrentUser() user: UserProfileDto,
    @Query('date') date?: string,
    @Query('include_deleted') includeDeleted?: string,
  ) {
    return {
      visitors: this.visitors.listVisitors(user, date, includeDeleted === 'true'),
    };
  }

  @Post('visitors')
  @Roles('student', 'oic', 'admin')
  createVisitor(@Body() body: CreateVisitorLogDto, @CurrentUser() user: UserProfileDto) {
    return this.visitors.createVisitor(body, user);
  }

  @Patch('visitors/:id/checkout')
  @Roles('student', 'oic', 'admin')
  checkoutVisitor(
    @Param('id') id: string,
    @Body() body: CheckoutVisitorDto,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.visitors.checkoutVisitor(id, body, user);
  }

  @Patch('visitors/:id')
  @Roles('oic', 'admin')
  updateVisitor(
    @Param('id') id: string,
    @Body() body: Partial<CreateVisitorLogDto>,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.visitors.updateVisitor(id, body, user);
  }

  @Delete('visitors/:id')
  @Roles('oic', 'admin')
  deleteVisitor(
    @Param('id') id: string,
    @Body() body: SoftDeleteEntryDto,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.visitors.softDeleteVisitor(id, body, user);
  }

  @Get('baggage')
  @Roles('student', 'oic', 'admin')
  listBaggage(
    @CurrentUser() user: UserProfileDto,
    @Query('date') date?: string,
    @Query('include_deleted') includeDeleted?: string,
  ) {
    return {
      baggage: this.visitors.listBaggage(user, date, includeDeleted === 'true'),
    };
  }

  @Post('baggage')
  @Roles('student', 'oic', 'admin')
  createBaggage(@Body() body: CreateBaggageDto, @CurrentUser() user: UserProfileDto) {
    return this.visitors.createBaggage(body, user);
  }

  @Patch('baggage/:id/return')
  @Roles('student', 'oic', 'admin')
  returnBaggage(
    @Param('id') id: string,
    @Body() body: ReturnBaggageDto,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.visitors.returnBaggage(id, body, user);
  }

  @Patch('baggage/:id')
  @Roles('oic', 'admin')
  updateBaggage(
    @Param('id') id: string,
    @Body() body: Partial<CreateBaggageDto>,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.visitors.updateBaggage(id, body, user);
  }

  @Delete('baggage/:id')
  @Roles('oic', 'admin')
  deleteBaggage(
    @Param('id') id: string,
    @Body() body: SoftDeleteEntryDto,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.visitors.softDeleteBaggage(id, body, user);
  }

  @Get('papers-borrowed')
  @Roles('student', 'oic', 'admin')
  listPapers(
    @CurrentUser() user: UserProfileDto,
    @Query('date') date?: string,
    @Query('include_deleted') includeDeleted?: string,
  ) {
    return {
      paperLoans: this.visitors.listPaperLoans(user, date, includeDeleted === 'true'),
    };
  }

  @Post('papers-borrowed')
  @Roles('student', 'oic', 'admin')
  createPaper(@Body() body: CreatePaperLoanDto, @CurrentUser() user: UserProfileDto) {
    return this.visitors.createPaperLoan(body, user);
  }

  @Patch('papers-borrowed/:id/return')
  @Roles('student', 'oic', 'admin')
  returnPaper(
    @Param('id') id: string,
    @Body() body: ReturnPaperLoanDto,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.visitors.returnPaperLoan(id, body, user);
  }

  @Patch('papers-borrowed/:id')
  @Roles('oic', 'admin')
  updatePaper(
    @Param('id') id: string,
    @Body() body: Partial<CreatePaperLoanDto>,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.visitors.updatePaperLoan(id, body, user);
  }

  @Delete('papers-borrowed/:id')
  @Roles('oic', 'admin')
  deletePaper(
    @Param('id') id: string,
    @Body() body: SoftDeleteEntryDto,
    @CurrentUser() user: UserProfileDto,
  ) {
    return this.visitors.softDeletePaperLoan(id, body, user);
  }

  @Get('visitor-log/summary')
  @Roles('student', 'oic', 'admin')
  summary(
    @CurrentUser() user: UserProfileDto,
    @Query('date') date?: string,
    @Query('section_id') sectionId?: string,
  ): VisitorLogSummaryDto {
    return this.visitors.getSummary(user, date, sectionId);
  }
}
