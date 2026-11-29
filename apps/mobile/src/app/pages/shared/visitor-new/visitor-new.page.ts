import { Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonInput,
  IonLabel,
  IonSegment,
  IonSegmentButton,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import {
  getLibraryDateString,
  type BaggageRecordDto,
  type PaperLoanDto,
  type VisitorLogDto,
} from '@vits/shared-types';
import { AuthService } from '../../../core/auth.service';
import { OutboxRepository, VisitorsRepository } from '../../../core/db/repositories';
import { SyncService } from '../../../core/sync/sync.service';

@Component({
  selector: 'app-visitor-new',
  templateUrl: './visitor-new.page.html',
  standalone: true,
  imports: [
    FormsModule,
    IonHeader,
    IonToolbar,
    IonButtons,
    IonBackButton,
    IonTitle,
    IonContent,
    IonSegment,
    IonSegmentButton,
    IonLabel,
    IonInput,
    IonButton,
  ],
})
export class VisitorNewPage {
  private readonly auth = inject(AuthService);
  private readonly visitorsRepo = inject(VisitorsRepository);
  private readonly outbox = inject(OutboxRepository);
  private readonly sync = inject(SyncService);
  private readonly nav = inject(NavController);

  kind: 'Visitor' | 'Baggage' | 'Paper' = 'Visitor';
  name = '';
  idNumber = '';
  detail = '';

  get detailLabel(): string {
    return this.kind === 'Paper'
      ? 'Paper title & reference code'
      : this.kind === 'Baggage'
        ? 'Locker / claim tag'
        : 'Purpose of visit';
  }

  async save(): Promise<void> {
    const user = this.auth.currentUser();
    if (!user) return;
    const sectionId = user.sectionIds[0] ?? 'sec-periodicals';
    const sectionName = user.sectionNames[0] ?? 'Periodicals & Serials';
    const now = new Date().toISOString();
    const today = getLibraryDateString(new Date(), 'Asia/Manila');

    if (this.kind === 'Visitor') {
      const id = `vis-${crypto.randomUUID().slice(0, 8)}`;
      const entry: VisitorLogDto = {
        id,
        sectionId,
        sectionName,
        recordedByUserId: user.id,
        recordedByName: user.fullName,
        visitorName: this.name.trim(),
        visitorIdNumber: this.idNumber.trim() || null,
        affiliation: 'university_student',
        collegeOrOrg: null,
        purpose: this.detail.trim(),
        logDate: today,
        checkedInAt: now,
        checkedOutAt: null,
        notes: null,
        deletedAt: null,
        deletedByUserId: null,
        deletedByName: null,
        deleteReason: null,
        version: 1,
      };
      await this.visitorsRepo.upsertVisitor(entry);
      await this.outbox.enqueue({
        entityType: 'visitor',
        entityId: id,
        type: 'visitor.checkin',
        label: `Visitor check-in (${entry.visitorName})`,
        payload: {
          sectionId,
          visitorName: entry.visitorName,
          visitorIdNumber: entry.visitorIdNumber ?? undefined,
          affiliation: 'university_student',
          purpose: entry.purpose,
        },
      });
    } else if (this.kind === 'Baggage') {
      const id = `bag-${crypto.randomUUID().slice(0, 8)}`;
      const entry: BaggageRecordDto = {
        id,
        sectionId,
        sectionName,
        visitorLogId: null,
        ownerName: this.name.trim(),
        ownerIdNumber: this.idNumber.trim() || 'N/A',
        lockerOrClaimTag: this.detail.trim(),
        itemDescription: null,
        status: 'deposited',
        logDate: today,
        depositedAt: now,
        receivedByName: user.fullName,
        returnedAt: null,
        notes: null,
        deletedAt: null,
        deletedByUserId: null,
        deletedByName: null,
        deleteReason: null,
        version: 1,
      };
      await this.visitorsRepo.upsertBaggage(entry);
      await this.outbox.enqueue({
        entityType: 'baggage',
        entityId: id,
        type: 'baggage.deposit',
        label: `Baggage deposit (${entry.lockerOrClaimTag})`,
        payload: {
          sectionId,
          ownerName: entry.ownerName,
          ownerIdNumber: entry.ownerIdNumber,
          lockerOrClaimTag: entry.lockerOrClaimTag,
        },
      });
    } else {
      const id = `pap-${crypto.randomUUID().slice(0, 8)}`;
      const paperCode = `REF-${Date.now().toString().slice(-4)}`;
      const entry: PaperLoanDto = {
        id,
        sectionId,
        sectionName,
        paperCode,
        paperTitle: this.detail.trim(),
        paperAuthors: null,
        paperType: 'thesis',
        borrowerName: this.name.trim(),
        borrowerIdNumber: this.idNumber.trim() || 'N/A',
        borrowerDepartment: null,
        collateralIdType: null,
        status: 'borrowed',
        logDate: today,
        borrowedAt: now,
        issuedByName: user.fullName,
        returnedAt: null,
        returnConditionNotes: null,
        deletedAt: null,
        deletedByUserId: null,
        deletedByName: null,
        deleteReason: null,
        version: 1,
      };
      await this.visitorsRepo.upsertPaperLoan(entry);
      await this.outbox.enqueue({
        entityType: 'paper_loan',
        entityId: id,
        type: 'paper_loan.borrow',
        label: `Paper loan (${entry.paperCode})`,
        payload: {
          sectionId,
          paperCode,
          paperTitle: entry.paperTitle,
          paperType: 'thesis',
          borrowerName: entry.borrowerName,
          borrowerIdNumber: entry.borrowerIdNumber,
        },
      });
    }

    this.sync.scheduleDebouncedSync();
    await this.auth.notify('Entry saved & queued');
    this.nav.back();
  }
}
