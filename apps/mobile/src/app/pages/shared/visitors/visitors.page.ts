import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonFab,
  IonFabButton,
  IonHeader,
  IonIcon,
  IonLabel,
  IonRefresher,
  IonRefresherContent,
  IonSegment,
  IonSegmentButton,
  IonTitle,
  IonToggle,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import { AuthService } from '../../../core/auth.service';
import { OutboxRepository, VisitorsRepository } from '../../../core/db/repositories';
import { SyncService } from '../../../core/sync/sync.service';

interface VisitorDisplayRow {
  id: string;
  entityKind: 'visitor' | 'baggage' | 'paper_loan';
  badgeKind: 'Visitor' | 'Baggage' | 'Book / Thesis';
  title: string;
  detail: string;
  time: string;
  active: boolean;
  deleted: boolean;
  deleteReason: string | null;
  pendingSync: boolean;
}

@Component({
  selector: 'app-visitors',
  templateUrl: './visitors.page.html',
  standalone: true,
  imports: [
    FormsModule,
    IonHeader,
    IonToolbar,
    IonButtons,
    IonBackButton,
    IonTitle,
    IonContent,
    IonRefresher,
    IonRefresherContent,
    IonSegment,
    IonSegmentButton,
    IonLabel,
    IonButton,
    IonToggle,
    IonFab,
    IonFabButton,
    IonIcon,
  ],
})
export class VisitorsPage {
  readonly auth = inject(AuthService);
  private readonly visitorsRepo = inject(VisitorsRepository);
  private readonly outbox = inject(OutboxRepository);
  private readonly sync = inject(SyncService);
  private readonly nav = inject(NavController);

  filter = signal<'All' | 'Visitor' | 'Baggage' | 'Book / Thesis'>('All');
  readonly busy = signal(false);
  showDeleted = signal(false);

  toggleShowDeleted(ev: Event): void {
    this.showDeleted.set(Boolean((ev as CustomEvent).detail.checked));
  }

  readonly allEntries = computed<VisitorDisplayRow[]>(() => {
    const includeDel = this.auth.role() === 'OIC' && this.showDeleted();

    const vis: VisitorDisplayRow[] = this.visitorsRepo
      .visitors()
      .filter((v) => includeDel || v.deletedAt === null)
      .map((v) => ({
        id: v.id,
        entityKind: 'visitor',
        badgeKind: 'Visitor',
        title: v.visitorName,
        detail: `${v.purpose}${v.visitorIdNumber ? ` (${v.visitorIdNumber})` : ''}`,
        time: v.checkedInAt.slice(11, 16),
        active: v.checkedOutAt === null,
        deleted: v.deletedAt !== null,
        deleteReason: v.deleteReason,
        pendingSync: v.pendingSync,
      }));

    const bag: VisitorDisplayRow[] = this.visitorsRepo
      .baggage()
      .filter((b) => includeDel || b.deletedAt === null)
      .map((b) => ({
        id: b.id,
        entityKind: 'baggage',
        badgeKind: 'Baggage',
        title: b.ownerName,
        detail: `${b.lockerOrClaimTag}${b.itemDescription ? ` • ${b.itemDescription}` : ''}`,
        time: b.depositedAt.slice(11, 16),
        active: b.status !== 'returned',
        deleted: b.deletedAt !== null,
        deleteReason: b.deleteReason,
        pendingSync: b.pendingSync,
      }));

    const pap: VisitorDisplayRow[] = this.visitorsRepo
      .paperLoans()
      .filter((p) => includeDel || p.deletedAt === null)
      .map((p) => ({
        id: p.id,
        entityKind: 'paper_loan',
        badgeKind: 'Book / Thesis',
        title: p.borrowerName,
        detail: `${p.paperCode}: ${p.paperTitle}`,
        time: p.borrowedAt.slice(11, 16),
        active: p.status !== 'returned',
        deleted: p.deletedAt !== null,
        deleteReason: p.deleteReason,
        pendingSync: p.pendingSync,
      }));

    return [...vis, ...bag, ...pap];
  });

  readonly filtered = computed(() => {
    const f = this.filter();
    return f === 'All'
      ? this.allEntries()
      : this.allEntries().filter((e) => e.badgeKind === f);
  });

  readonly visitorCount = computed(
    () => this.allEntries().filter((e) => !e.deleted && e.badgeKind === 'Visitor').length,
  );
  readonly baggageCount = computed(
    () => this.allEntries().filter((e) => !e.deleted && e.badgeKind === 'Baggage').length,
  );
  readonly paperCount = computed(
    () => this.allEntries().filter((e) => !e.deleted && e.badgeKind === 'Book / Thesis').length,
  );

  async completeActive(e: VisitorDisplayRow): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      if (e.entityKind === 'visitor') {
        await this.visitorsRepo.markVisitorCheckedOut(e.id);
        await this.outbox.enqueue({
          entityType: 'visitor',
          entityId: e.id,
          type: 'visitor.checkout',
          label: `Check out visitor ${e.title}`,
          payload: { checkedOutAt: new Date().toISOString() },
        });
      } else if (e.entityKind === 'baggage') {
        await this.visitorsRepo.markBaggageReturned(e.id);
        await this.outbox.enqueue({
          entityType: 'baggage',
          entityId: e.id,
          type: 'baggage.return',
          label: `Return baggage ${e.title}`,
          payload: { returnedAt: new Date().toISOString() },
        });
      } else {
        await this.visitorsRepo.markPaperReturned(e.id);
        await this.outbox.enqueue({
          entityType: 'paper_loan',
          entityId: e.id,
          type: 'paper_loan.return',
          label: `Return paper ${e.title}`,
          payload: { returnedAt: new Date().toISOString() },
        });
      }
      this.sync.scheduleDebouncedSync();
      await this.auth.notify('Updated & queued for sync');
    } finally {
      this.busy.set(false);
    }
  }

  async softDelete(e: VisitorDisplayRow): Promise<void> {
    if (this.busy() || this.auth.role() !== 'OIC') return;
    const reason =
      typeof window !== 'undefined'
        ? window.prompt(`Reason for removing ${e.title}'s entry:`, 'Duplicate or mistaken entry')
        : 'Removed by OIC';
    if (!reason?.trim()) return;

    const user = this.auth.currentUser();
    if (!user) return;
    this.busy.set(true);
    try {
      await this.visitorsRepo.applySoftDelete(
        e.entityKind,
        e.id,
        user.id,
        user.fullName,
        reason.trim(),
      );
      const opType =
        e.entityKind === 'visitor'
          ? 'visitor.remove'
          : e.entityKind === 'baggage'
            ? 'baggage.remove'
            : 'paper_loan.remove';

      await this.outbox.enqueue({
        entityType: e.entityKind,
        entityId: e.id,
        type: opType,
        label: `Remove ${e.entityKind} entry`,
        payload: { reason: reason.trim() },
      });
      this.sync.scheduleDebouncedSync();
      await this.auth.notify('Entry soft-deleted & queued');
    } finally {
      this.busy.set(false);
    }
  }

  add(): void {
    void this.nav.navigateForward('/visitor-new');
  }

  async handleRefresh(event: Event): Promise<void> {
    try {
      await this.sync.syncNow(true).catch(() => undefined);
    } finally {
      void (event as { target?: { complete?: () => void } }).target?.complete?.();
    }
  }
}
