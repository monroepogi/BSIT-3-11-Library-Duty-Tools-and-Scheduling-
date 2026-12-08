import { HttpClient } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonRefresher,
  IonRefresherContent,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import { firstValueFrom } from 'rxjs';
import { ApiClient, ENVIRONMENT_CONFIG } from '@vits/shared-network';
import type { AttachmentMetaDto, LeaveRequestDto, RequestStatus, SwapRequestDto } from '@vits/shared-types';
import { AuthService } from '../../../core/auth.service';
import { OutboxRepository, RequestsRepository } from '../../../core/db/repositories';
import { SyncService } from '../../../core/sync/sync.service';

type DisplayRequest = {
  id: string;
  kind: 'swap' | 'leave';
  shiftLabel: string;
  reason: string;
  requesterUserId: string;
  targetUserId: string | null;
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
  imports: [
    IonHeader,
    IonToolbar,
    IonButtons,
    IonBackButton,
    IonTitle,
    IonContent,
    IonRefresher,
    IonRefresherContent,
    IonButton,
  ],
})
export class RequestsPage {
  readonly auth = inject(AuthService);
  private readonly api = inject(ApiClient, { optional: true });
  private readonly http = inject(HttpClient, { optional: true });
  private readonly env = inject(ENVIRONMENT_CONFIG, { optional: true });
  private readonly requestsRepo = inject(RequestsRepository);
  private readonly outbox = inject(OutboxRepository);
  private readonly sync = inject(SyncService);
  private readonly nav = inject(NavController);

  steps = ['Submitted', 'OIC', 'Admin'];
  readonly busy = signal(false);

  readonly requests = computed<DisplayRequest[]>(() => {
    const uid = this.auth.currentUser()?.id;
    const isOic = this.auth.role() === 'OIC';

    const swaps: DisplayRequest[] = this.requestsRepo.swapRequests().map((r) => ({
      id: r.id,
      kind: 'swap',
      shiftLabel: r.requesterShiftLabel,
      reason: r.reason,
      requesterUserId: r.requesterUserId,
      targetUserId: r.targetUserId,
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
      requesterUserId: r.requesterUserId,
      targetUserId: null,
      requesterName: r.requesterName,
      targetOrLeaveInfo: `${r.leaveType.toUpperCase()} leave`,
      createdAt: r.createdAt.slice(0, 10),
      status: r.status,
      pendingSync: r.pendingSync,
      raw: r,
    }));

    const merged = [...swaps, ...leaves].filter((item) => {
      if (isOic) return true;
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
    return 'Awaiting Partner';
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
    if (this.busy()) return;
    this.busy.set(true);
    try {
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
    } finally {
      this.busy.set(false);
    }
  }

  async endorse(r: DisplayRequest): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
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
    } finally {
      this.busy.set(false);
    }
  }

  async decline(r: DisplayRequest): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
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
    } finally {
      this.busy.set(false);
    }
  }

  async respondSwap(r: DisplayRequest, action: 'agree' | 'decline'): Promise<void> {
    if (this.busy() || !this.api) return;
    this.busy.set(true);
    try {
      await firstValueFrom(
        this.api.patch<{ action: 'agree' | 'decline' }, SwapRequestDto>(
          `/requests/${r.id}/respond`,
          { action },
          { endpointGroup: 'requests' },
        ),
      );
      await this.sync.syncNow().catch(() => undefined);
      await this.auth.notify(
        action === 'agree' ? 'Agreed to swap — sent to OIC' : 'Swap request declined',
      );
    } catch (err) {
      await this.auth.notify(err instanceof Error ? err.message : 'Unable to respond to swap');
    } finally {
      this.busy.set(false);
    }
  }

  newRequest(): void {
    void this.nav.navigateForward('/request-new');
  }

  leaveAttachments(r: DisplayRequest): AttachmentMetaDto[] {
    return r.kind === 'leave' ? ((r.raw as LeaveRequestDto).attachments ?? []) : [];
  }

  async openAttachment(att: AttachmentMetaDto): Promise<void> {
    if (!this.http || !this.env) return;
    try {
      const base = this.env.apiBaseUrl.replace(/\/+$/, '');
      const blob = await firstValueFrom(
        this.http.get(`${base}/v1/attachments/${att.id}/download`, { responseType: 'blob' }),
      );
      const url = URL.createObjectURL(blob);
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      await this.auth.notify('Attachment file could not be loaded.');
    }
  }

  async handleRefresh(event: Event): Promise<void> {
    try {
      await this.sync.syncNow(true).catch(() => undefined);
    } finally {
      void (event as { target?: { complete?: () => void } }).target?.complete?.();
    }
  }
}
