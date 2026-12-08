import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  IonButton,
  IonContent,
  IonHeader,
  IonIcon,
  IonInput,
  IonLabel,
  IonRefresher,
  IonRefresherContent,
  IonSegment,
  IonSegmentButton,
  IonTitle,
  IonToolbar,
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

type LogFilter = 'All' | 'Visitor' | 'Baggage' | 'BookThesis';

interface DutyLogRow {
  id: string;
  entityKind: 'visitor' | 'baggage' | 'paper_loan';
  badgeKind: 'Visitor' | 'Baggage' | 'Book' | 'Thesis';
  title: string;
  detail: string;
  time: string;
  active: boolean;
  statusLabel: string;
  pendingSync: boolean;
  sortKey: string;
}

@Component({
  selector: 'app-tasks',
  templateUrl: './tasks.page.html',
  standalone: true,
  imports: [
    FormsModule,
    IonHeader,
    IonToolbar,
    IonTitle,
    IonContent,
    IonSegment,
    IonSegmentButton,
    IonLabel,
    IonInput,
    IonRefresher,
    IonRefresherContent,
    IonButton,
    IonIcon,
  ],
})
export class TasksPage implements OnInit {
  readonly auth = inject(AuthService);
  private readonly visitorsRepo = inject(VisitorsRepository);
  private readonly outbox = inject(OutboxRepository);
  private readonly sync = inject(SyncService);

  readonly search = signal('');
  readonly activeOnly = signal(false);
  readonly filter = signal<LogFilter>('All');
  readonly showForm = signal(false);
  readonly selectedEntry = signal<DutyLogRow | null>(null);
  readonly saving = signal(false);
  readonly baggagePage = signal<0 | 1>(0);
  readonly slots = Array.from({ length: 100 }, (_, i) => String(i + 1).padStart(2, '0'));
  readonly visibleSlots = computed(() =>
    this.slots.slice(this.baggagePage() * 50, this.baggagePage() * 50 + 50),
  );

  formKind: 'Visitor' | 'Baggage' | 'BookThesis' = 'Visitor';
  materialType: 'Book' | 'Thesis' = 'Book';
  personName = '';
  idNumber = '';
  primaryDetail = '';
  extraDetail = '';

  readonly entries = computed<DutyLogRow[]>(() => {
    const vis: DutyLogRow[] = this.visitorsRepo
      .visitors()
      .filter((v) => v.deletedAt === null)
      .map((v) => ({
        id: v.id,
        entityKind: 'visitor',
        badgeKind: 'Visitor',
        title: v.visitorName,
        detail: `${v.purpose}${v.visitorIdNumber ? ` • ${v.visitorIdNumber}` : ''}`,
        time: v.checkedInAt.slice(11, 16),
        active: v.checkedOutAt === null,
        statusLabel: v.checkedOutAt === null ? 'Checked In' : 'Checked Out',
        pendingSync: v.pendingSync,
        sortKey: v.checkedInAt,
      }));

    const bag: DutyLogRow[] = this.visitorsRepo
      .baggage()
      .filter((b) => b.deletedAt === null)
      .map((b) => ({
        id: b.id,
        entityKind: 'baggage',
        badgeKind: 'Baggage',
        title: b.ownerName,
        detail: `${b.lockerOrClaimTag}${b.itemDescription ? ` • ${b.itemDescription}` : ''}`,
        time: b.depositedAt.slice(11, 16),
        active: b.status !== 'returned',
        statusLabel: b.status === 'returned' ? 'Returned' : 'Held',
        pendingSync: b.pendingSync,
        sortKey: b.depositedAt,
      }));

    const loans: DutyLogRow[] = this.visitorsRepo
      .paperLoans()
      .filter((p) => p.deletedAt === null)
      .map((p) => ({
        id: p.id,
        entityKind: 'paper_loan',
        badgeKind: p.paperCode.toUpperCase().startsWith('BOOK-') ? 'Book' : 'Thesis',
        title: p.borrowerName,
        detail: `${p.paperCode}: ${p.paperTitle}`,
        time: p.borrowedAt.slice(11, 16),
        active: p.status !== 'returned',
        statusLabel: p.status === 'returned' ? 'Returned' : 'Borrowed',
        pendingSync: p.pendingSync,
        sortKey: p.borrowedAt,
      }));

    return [...vis, ...bag, ...loans].sort((a, b) => b.sortKey.localeCompare(a.sortKey));
  });

  readonly filteredEntries = computed(() => {
    const f = this.filter();
    const q = this.search().trim().toLowerCase();
    const rows = this.entries().filter(
      (e) => (!this.activeOnly() || e.active) && (!q || `${e.title} ${e.detail}`.toLowerCase().includes(q)),
    );
    if (f === 'All') return rows;
    if (f === 'BookThesis') {
      return rows.filter((e) => e.badgeKind === 'Book' || e.badgeKind === 'Thesis');
    }
    return rows.filter((e) => e.badgeKind === f);
  });

  readonly visitorCount = computed(
    () => this.entries().filter((e) => e.badgeKind === 'Visitor').length,
  );
  readonly baggageCount = computed(
    () => this.entries().filter((e) => e.badgeKind === 'Baggage').length,
  );
  readonly loanCount = computed(
    () => this.entries().filter((e) => e.badgeKind === 'Book' || e.badgeKind === 'Thesis').length,
  );

  ngOnInit(): void {
    void this.auth.ensureInitialized();
  }

  ionViewWillEnter(): void {
    void this.sync.syncNow().catch(() => undefined);
  }

  async handleRefresh(event: Event): Promise<void> {
    const refresher = event.target as { complete?: () => Promise<void> } | null;
    try {
      await this.sync.syncNow(true).catch(() => undefined);
    } finally {
      await refresher?.complete?.();
    }
  }

  slotOccupied(tag: string): boolean {
    return this.visitorsRepo
      .baggage()
      .some((b) => !b.deletedAt && b.status !== 'returned' && b.lockerOrClaimTag.trim().toLowerCase() === tag.toLowerCase());
  }

  chooseSlot(tag: string): void {
    if (this.slotOccupied(tag)) {
      this.filter.set('Baggage');
      this.search.set(tag);
      this.activeOnly.set(true);
      this.showForm.set(false);
      return;
    }
    this.resetFormFields();
    this.formKind = 'Baggage';
    this.primaryDetail = tag;
    this.showForm.set(true);
  }

  toggleForm(): void {
    const next = !this.showForm();
    this.showForm.set(next);
    if (next) {
      this.resetFormFields();
    }
  }

  onFilterChange(val: unknown): void {
    if (val === 'Visitor' || val === 'Baggage' || val === 'BookThesis') {
      this.filter.set(val);
    } else {
      this.filter.set('All');
    }
  }

  onIdNumberInput(ev: Event): void {
    const raw = String((ev as CustomEvent<{ value?: string }>).detail?.value ?? this.idNumber ?? '');
    const clean = raw.replace(/[^0-9-]/g, '');
    this.idNumber = clean;
    const target = ev.target as { value?: string } | null;
    if (target && target.value !== clean) {
      target.value = clean;
    }
  }

  canSubmit(): boolean {
    return Boolean(this.personName.trim() && this.primaryDetail.trim());
  }

  async submitEntry(): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      await this.saveEntry();
    } catch {
      await this.auth.notify('Unable to save entry. Please retry.');
    } finally {
      this.saving.set(false);
    }
  }

  async confirmEntry(): Promise<void> {
    const row = this.selectedEntry();
    if (!row || this.saving()) return;
    this.saving.set(true);
    try {
      await this.completeEntry(row);
      this.selectedEntry.set(null);
    } catch {
      await this.auth.notify('Unable to update entry. Please retry.');
    } finally {
      this.saving.set(false);
    }
  }

  async saveEntry(): Promise<void> {
    const user = this.auth.currentUser();
    if (!user || !this.canSubmit()) return;
    if (
      this.formKind === 'Baggage' &&
      this.visitorsRepo
        .baggage()
        .some(
          (b) =>
            !b.deletedAt &&
            b.status !== 'returned' &&
            b.lockerOrClaimTag.trim().toLowerCase() === this.primaryDetail.trim().toLowerCase(),
        )
    ) {
      await this.auth.notify('This baggage slot is already occupied.');
      return;
    }
    if (
      this.formKind === 'Visitor' &&
      this.idNumber.trim() &&
      this.visitorsRepo
        .visitors()
        .some((v) => !v.deletedAt && !v.checkedOutAt && v.visitorIdNumber === this.idNumber.trim())
    ) {
      await this.auth.notify('This visitor is already checked in.');
      return;
    }

    const sectionId = user.sectionIds[0] ?? 'sec-periodicals';
    const sectionName = 'PLV CEIT Library';
    const cleanIdNumber = this.idNumber.replace(/[^0-9-]/g, '').trim();
    this.idNumber = cleanIdNumber;
    const now = new Date().toISOString();
    const today = getLibraryDateString(new Date(), 'Asia/Manila');

    if (this.formKind === 'Visitor') {
      const id = `vis-${crypto.randomUUID().slice(0, 8)}`;
      const entry: VisitorLogDto = {
        id,
        sectionId,
        sectionName,
        recordedByUserId: user.id,
        recordedByName: user.fullName,
        visitorName: this.personName.trim(),
        visitorIdNumber: cleanIdNumber || null,
        affiliation: 'university_student',
        collegeOrOrg: null,
        purpose: this.primaryDetail.trim(),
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
    } else if (this.formKind === 'Baggage') {
      const id = `bag-${crypto.randomUUID().slice(0, 8)}`;
      const entry: BaggageRecordDto = {
        id,
        sectionId,
        sectionName,
        visitorLogId: null,
        ownerName: this.personName.trim(),
        ownerIdNumber: cleanIdNumber || 'N/A',
        lockerOrClaimTag: this.primaryDetail.trim(),
        itemDescription: this.extraDetail.trim() || null,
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
          itemDescription: entry.itemDescription ?? undefined,
        },
      });
    } else {
      const id = `pap-${crypto.randomUUID().slice(0, 8)}`;
      const rawCode = this.extraDetail.trim();
      const prefix = this.materialType === 'Book' ? 'BOOK-' : 'THESIS-';
      const normalizedCode = rawCode
        ? rawCode.toUpperCase().startsWith('BOOK-') || rawCode.toUpperCase().startsWith('THESIS-')
          ? rawCode
          : `${prefix}${rawCode}`
        : `${prefix}${Date.now().toString().slice(-4)}`;

      const entry: PaperLoanDto = {
        id,
        sectionId,
        sectionName,
        paperCode: normalizedCode,
        paperTitle: this.primaryDetail.trim(),
        paperAuthors: null,
        paperType: 'thesis',
        borrowerName: this.personName.trim(),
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
        label: `${this.materialType} loan (${entry.paperCode})`,
        payload: {
          sectionId,
          paperCode: normalizedCode,
          paperTitle: entry.paperTitle,
          paperType: 'thesis',
          borrowerName: entry.borrowerName,
          borrowerIdNumber: entry.borrowerIdNumber,
        },
      });
    }

    this.resetFormFields();
    this.showForm.set(false);
    this.sync.scheduleDebouncedSync(100);
    await this.auth.notify('Duty log entry saved');
  }

  async completeEntry(row: DutyLogRow): Promise<void> {
    if (row.entityKind === 'visitor') {
      await this.visitorsRepo.markVisitorCheckedOut(row.id);
      await this.outbox.enqueue({
        entityType: 'visitor',
        entityId: row.id,
        type: 'visitor.checkout',
        label: `Check out visitor ${row.title}`,
        payload: { checkedOutAt: new Date().toISOString() },
      });
    } else if (row.entityKind === 'baggage') {
      await this.visitorsRepo.markBaggageReturned(row.id);
      await this.outbox.enqueue({
        entityType: 'baggage',
        entityId: row.id,
        type: 'baggage.return',
        label: `Return baggage ${row.title}`,
        payload: { returnedAt: new Date().toISOString() },
      });
    } else {
      await this.visitorsRepo.markPaperReturned(row.id);
      await this.outbox.enqueue({
        entityType: 'paper_loan',
        entityId: row.id,
        type: 'paper_loan.return',
        label: `Return material ${row.title}`,
        payload: { returnedAt: new Date().toISOString() },
      });
    }
    this.sync.scheduleDebouncedSync(100);
    await this.auth.notify('Entry updated');
  }

  private resetFormFields(): void {
    this.personName = '';
    this.idNumber = '';
    this.primaryDetail = '';
    this.extraDetail = '';
  }
}
