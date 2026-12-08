import { Component, inject, signal } from '@angular/core';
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

  readonly saving = signal(false);
  kind: 'Visitor' | 'Baggage' | 'Paper' = 'Visitor';
  name = '';
  idNumber = '';
  detail = '';

  onIdNumberInput(ev: Event): void {
    const raw = String((ev as CustomEvent<{ value?: string }>).detail?.value ?? this.idNumber ?? '');
    const clean = raw.replace(/[^0-9-]/g, '');
    this.idNumber = clean;
    const target = ev.target as { value?: string } | null;
    if (target && target.value !== clean) {
      target.value = clean;
    }
  }

  get detailLabel(): string {
    return this.kind === 'Paper'
      ? 'Book / Thesis title & ref code'
      : this.kind === 'Baggage'
        ? 'Locker / claim tag'
        : 'Purpose of visit';
  }

  async save(): Promise<void> {
    if (this.saving()) return;
    const user = this.auth.currentUser();
    if (!user) return;
    this.saving.set(true);
    try {
    const sectionId = user.sectionIds[0] ?? 'sec-periodicals';
    const sectionName = user.sectionNames[0] ?? 'Periodicals & Serials';
    const now = new Date().toISOString();
    const today = getLibraryDateString(new Date(), 'Asia/Manila');
    const cleanIdNumber = this.idNumber.replace(/[^0-9-]/g, '').trim();
    this.idNumber = cleanIdNumber;

    if (this.kind === 'Visitor') {
      const id = `vis-${crypto.randomUUID().slice(0, 8)}`;
      const entry: VisitorLogDto = {
        id,
        sectionId,
        sectionName,
        recordedByUserId: user.id,
        recordedByName: user.fullName,
        visitorName: this.name.trim(),
        visitorIdNumber: cleanIdNumber || null,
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
        ownerIdNumber: cleanIdNumber || 'N/A',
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
        borrowerIdNumber: cleanIdNumber || 'N/A',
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
    } finally {
      this.saving.set(false);
    }
  }
}
