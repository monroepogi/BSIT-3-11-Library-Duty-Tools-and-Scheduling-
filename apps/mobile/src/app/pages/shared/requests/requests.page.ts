import { Component, computed, inject } from '@angular/core';
import {
  IonButton,
  IonContent,
  IonFab,
  IonFabButton,
  IonHeader,
  IonIcon,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import type { LeaveRequestDto, RequestStatus, SwapRequestDto } from '@vits/shared-types';
import { AuthService } from '../../../core/auth.service';
import { OutboxRepository, RequestsRepository } from '../../../core/db/repositories';
import { SyncService } from '../../../core/sync/sync.service';

type DisplayRequest = {
  id: string;
  kind: 'swap' | 'leave';
  shiftLabel: string;
  reason: string;
  requesterName: string;
  targetOrLeaveInfo: string;
  createdAt: string;
  status: RequestStatus;
  pendingSync: boolean;
  raw: (SwapRequestDto | LeaveRequestDto) & { pendingSync: boolean };
};

@Component({
  selector: 'app-requests',
  templateUrl: './requests.page.html',
  standalone: true,
  imports: [IonHeader, IonToolbar, IonTitle, IonContent, IonButton, IonFab, IonFabButton, IonIcon],
})
export class RequestsPage {
  readonly auth = inject(AuthService);
  private readonly requestsRepo = inject(RequestsRepository);
  private readonly outbox = inject(OutboxRepository);
  private readonly sync = inject(SyncService);
  private readonly nav = inject(NavController);

  steps = ['Submitted', 'OIC', 'Admin'];

  readonly requests = computed<DisplayRequest[]>(() => {
    const uid = this.auth.currentUser()?.id;
    const isOic = this.auth.role() === 'OIC';
    const sectionIds = this.auth.currentUser()?.sectionIds ?? [];

    const swaps: DisplayRequest[] = this.requestsRepo.swapRequests().map((r) => ({
      id: r.id,
      kind: 'swap',
      shiftLabel: r.requesterShiftLabel,
      reason: r.reason,
      requesterName: r.requesterName,
      targetOrLeaveInfo: `Swap with ${r.targetUserName}`,
      createdAt: r.createdAt.slice(0, 10),
      status: r.status,
      pendingSync: r.pendingSync,
      raw: r,
    }));

    const leaves: DisplayRequest[] = this.requestsRepo.leaveRequests().map((r) => ({
      id: r.id,
      kind: 'leave',
      shiftLabel: r.shiftLabel,
      reason: r.reason,
      requesterName: r.requesterName,
      targetOrLeaveInfo: `${r.leaveType.toUpperCase()} leave`,
      createdAt: r.createdAt.slice(0, 10),
      status: r.status,
      pendingSync: r.pendingSync,
      raw: r,
    }));

    const merged = [...swaps, ...leaves].filter((item) => {
      if (isOic) return sectionIds.includes(item.raw.sectionId);
      if (item.kind === 'swap') {
        const s = item.raw as SwapRequestDto;
        return s.requesterUserId === uid || s.targetUserId === uid;
      }
      return item.raw.requesterUserId === uid;
    });

    return merged.sort((a, b) => b.raw.createdAt.localeCompare(a.raw.createdAt));
  });

  statusLabel(status: RequestStatus): string {
    if (status === 'pending_endorsement') return 'Pending OIC';
    if (status === 'endorsed') return 'Endorsed';
    if (status === 'approved') return 'Approved';
    if (status === 'rejected') return 'Rejected';
    if (status === 'cancelled') return 'Cancelled';
    return 'Draft';
  }

  chip(status: RequestStatus): string {
    if (status === 'approved') return 'ok';
    if (status === 'rejected' || status === 'cancelled') return 'bad';
    if (status === 'endorsed') return 'info';
    return 'warn';
  }

  private stepCount(status: RequestStatus): number {
    if (status === 'draft' || status === 'pending_endorsement') return 1;
    if (status === 'endorsed') return 2;
    return 3;
  }

  stepClass(i: number, r: DisplayRequest): string {
    const count = this.stepCount(r.status);
    const done = i < count ? 'done' : '';
    const bad = (r.status === 'rejected' || r.status === 'cancelled') && i === count - 1 ? ' bad' : '';
    return done + bad;
  }

  async cancel(r: DisplayRequest): Promise<void> {
    await this.requestsRepo.applyLocalStatus(r.id, r.kind, 'cancelled', this.auth.userName());
    await this.outbox.enqueue({
      entityType: 'request',
      entityId: r.id,
      type: 'request.cancel',
      label: `Cancel ${r.kind} request`,
      payload: { requestKind: r.kind, reason: 'Cancelled by student' },
    });
    this.sync.scheduleDebouncedSync();
    await this.auth.notify('Request cancelled & queued');
  }

  async endorse(r: DisplayRequest): Promise<void> {
    await this.requestsRepo.applyLocalStatus(r.id, r.kind, 'endorsed', this.auth.userName());
    await this.outbox.enqueue({
      entityType: 'request',
      entityId: r.id,
      type: 'request.endorse',
      label: `Endorse ${r.kind} request`,
      payload: { requestKind: r.kind, action: 'endorse', remarks: 'Endorsed by OIC' },
    });
    this.sync.scheduleDebouncedSync();
    await this.auth.notify('Request endorsed & queued');
  }

  async decline(r: DisplayRequest): Promise<void> {
    await this.requestsRepo.applyLocalStatus(r.id, r.kind, 'rejected', this.auth.userName());
    await this.outbox.enqueue({
      entityType: 'request',
      entityId: r.id,
      type: 'request.endorse',
      label: `Decline ${r.kind} request`,
      payload: { requestKind: r.kind, action: 'reject', remarks: 'Declined by OIC' },
    });
    this.sync.scheduleDebouncedSync();
    await this.auth.notify('Request declined & queued');
  }

  newRequest(): void {
    void this.nav.navigateForward('/request-new');
  }
}
