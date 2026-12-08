import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonInput,
  IonLabel,
  IonSegment,
  IonSegmentButton,
  IonSelect,
  IonSelectOption,
  IonTextarea,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import { firstValueFrom } from 'rxjs';
import { ApiClient, ConnectivityService } from '@vits/shared-network';
import type {
  AttachmentMetaDto,
  LeaveRequestDto,
  LeaveType,
  SwapRequestDto,
  UploadAttachmentRequestDto,
} from '@vits/shared-types';
import { AuthService } from '../../../core/auth.service';
import {
  OutboxRepository,
  RequestsRepository,
  ShiftsRepository,
} from '../../../core/db/repositories';
import { SyncService } from '../../../core/sync/sync.service';

const ALLOWED_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']);
const MAX_BYTES = 5 * 1024 * 1024;

@Component({
  selector: 'app-request-new',
  templateUrl: './request-new.page.html',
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
    IonSelect,
    IonSelectOption,
    IonTextarea,
    IonButton,
    IonIcon,
  ],
})
export class RequestNewPage {
  private readonly auth = inject(AuthService);
  private readonly api = inject(ApiClient);
  private readonly connectivity = inject(ConnectivityService);
  private readonly shiftsRepo = inject(ShiftsRepository);
  private readonly requestsRepo = inject(RequestsRepository);
  private readonly outbox = inject(OutboxRepository);
  private readonly sync = inject(SyncService);
  private readonly nav = inject(NavController);

  readonly shifts = computed(() => {
    const uid = this.auth.currentUser()?.id;
    return this.shiftsRepo
      .shifts()
      .filter((s) => s.userId === uid && s.status === 'scheduled');
  });

  readonly partnerSearch = signal('');
  readonly matchedPartners = signal<Array<{ id: string; name: string; universityId?: string }>>([]);
  readonly partnerSearchBusy = signal(false);
  readonly saving = signal(false);

  readonly colleagueOptions = computed(() => {
    const matches = this.matchedPartners();
    const selectedId = this.targetUserId;
    if (selectedId && !matches.some((m) => m.id === selectedId) && this.selectedPartnerLabel) {
      return [{ id: selectedId, name: this.selectedPartnerLabel }, ...matches];
    }
    return matches;
  });

  kind: 'Swap' | 'Leave' = 'Swap';
  selectedShift = '';
  targetUserId = '';
  private selectedPartnerLabel = '';
  leaveType: LeaveType = 'academic';
  reason = '';
  fileName = '';
  readonly attachmentError = signal<string | null>(null);
  private uploadedAttachment: AttachmentMetaDto | null = null;

  async searchPartners(query: string): Promise<void> {
    this.partnerSearch.set(query);
    const trimmed = query.trim();
    if (!trimmed) {
      this.matchedPartners.set([]);
      return;
    }
    if (!this.connectivity.isOnline()) {
      const uid = this.auth.currentUser()?.id;
      const lower = trimmed.toLowerCase();
      const map = new Map<string, { id: string; name: string }>();
      for (const s of this.shiftsRepo.shifts()) {
        if (s.userId && s.userId !== uid && s.userFullName.trim().toLowerCase() === lower) {
          map.set(s.userId, { id: s.userId, name: s.userFullName });
        }
      }
      this.matchedPartners.set(Array.from(map.values()));
      return;
    }
    this.partnerSearchBusy.set(true);
    try {
      const res = await firstValueFrom(
        this.api.get<{ partners: Array<{ id: string; name: string; universityId: string }> }>(
          '/requests/swap-partners',
          { endpointGroup: 'requests', params: { q: trimmed } },
        ),
      );
      this.matchedPartners.set(res.partners);
      if (res.partners.length === 1) {
        this.targetUserId = res.partners[0].id;
        this.selectedPartnerLabel = res.partners[0].name;
      }
    } catch {
      this.matchedPartners.set([]);
    } finally {
      this.partnerSearchBusy.set(false);
    }
  }

  selectPartner(p: { id: string; name: string }): void {
    this.targetUserId = p.id;
    this.selectedPartnerLabel = p.name;
  }

  async onFile(ev: Event): Promise<void> {
    this.attachmentError.set(null);
    const f = (ev.target as HTMLInputElement).files?.[0];
    if (!f) {
      this.fileName = '';
      this.uploadedAttachment = null;
      return;
    }
    if (!ALLOWED_TYPES.has(f.type.toLowerCase())) {
      this.attachmentError.set('Unsupported file type. Use PDF, JPEG, PNG, or WEBP.');
      this.fileName = '';
      this.uploadedAttachment = null;
      return;
    }
    if (f.size > MAX_BYTES) {
      this.attachmentError.set('File exceeds 5 MB limit.');
      this.fileName = '';
      this.uploadedAttachment = null;
      return;
    }

    this.fileName = f.name;
    if (this.connectivity.isOnline()) {
      try {
        const base64 = await this.readAsBase64(f);
        this.uploadedAttachment = await firstValueFrom(
          this.api.post<UploadAttachmentRequestDto, AttachmentMetaDto>(
            '/attachments',
            { fileName: f.name, mimeType: f.type, contentBase64: base64 },
            { endpointGroup: 'requests' },
          ),
        );
      } catch {
        this.uploadedAttachment = {
          id: `att-${crypto.randomUUID().slice(0, 8)}`,
          fileName: f.name,
          mimeType: f.type,
          sizeBytes: f.size,
        };
      }
    } else {
      this.uploadedAttachment = {
        id: `att-${crypto.randomUUID().slice(0, 8)}`,
        fileName: f.name,
        mimeType: f.type,
        sizeBytes: f.size,
      };
    }
  }

  private readAsBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  async submit(): Promise<void> {
    if (this.saving()) return;
    const user = this.auth.currentUser();
    const s = this.shifts().find((x) => x.id === this.selectedShift);
    if (!user || !s) return;

    this.saving.set(true);
    try {
      const now = new Date().toISOString();
      if (this.kind === 'Swap') {
        const colleague = this.colleagueOptions().find((c) => c.id === this.targetUserId);
        if (!colleague) return;

        const id = `swp-${crypto.randomUUID().slice(0, 8)}`;
        const localReq: SwapRequestDto = {
          id,
          kind: 'swap',
          semesterId: s.semesterId,
          sectionId: s.sectionId,
          sectionName: s.sectionName,
          requesterUserId: user.id,
          requesterName: user.fullName,
          requesterShiftId: s.id,
          requesterShiftLabel: `${s.shiftDate} • ${s.sectionName}`,
          targetUserId: colleague.id,
          targetUserName: colleague.name,
          targetShiftId: null,
          targetShiftLabel: null,
          reason: this.reason.trim(),
          status: 'draft',
          endorsedBy: null,
          endorsedAt: null,
          decidedBy: null,
          decidedAt: null,
          decisionRemarks: null,
          createdAt: now,
          events: [],
          version: 1,
        };
        await this.requestsRepo.upsertLocalSwap(localReq);
        await this.outbox.enqueue({
          entityType: 'request',
          entityId: id,
          type: 'swap_request.submit',
          label: `Swap request (${s.sectionName})`,
          payload: {
            requesterShiftId: s.id,
            targetUserId: colleague.id,
            reason: this.reason.trim(),
            submitNow: true,
          },
        });
      } else {
        const id = `lve-${crypto.randomUUID().slice(0, 8)}`;
        const attachments = this.uploadedAttachment ? [this.uploadedAttachment] : [];
        const localReq: LeaveRequestDto = {
          id,
          kind: 'leave',
          semesterId: s.semesterId,
          sectionId: s.sectionId,
          sectionName: s.sectionName,
          requesterUserId: user.id,
          requesterName: user.fullName,
          shiftId: s.id,
          shiftLabel: `${s.shiftDate} • ${s.sectionName}`,
          leaveType: this.leaveType,
          reason: this.reason.trim(),
          attachments,
          status: 'pending_endorsement',
          endorsedBy: null,
          endorsedAt: null,
          decidedBy: null,
          decidedAt: null,
          decisionRemarks: null,
          createdAt: now,
          events: [],
          version: 1,
        };
        await this.requestsRepo.upsertLocalLeave(localReq);
        await this.outbox.enqueue({
          entityType: 'request',
          entityId: id,
          type: 'leave_request.submit',
          label: `Leave request (${s.shiftDate})`,
          payload: {
            shiftId: s.id,
            leaveType: this.leaveType,
            reason: this.reason.trim(),
            attachments,
            submitNow: true,
          },
        });
      }

      if (this.connectivity.isOnline()) {
        await this.sync.syncNow().catch(() => undefined);
      } else {
        this.sync.scheduleDebouncedSync();
      }
      await this.auth.notify(
        this.kind === 'Leave'
          ? 'Leave request submitted — awaiting OIC endorsement and Admin approval'
          : 'Swap request sent — waiting for partner student agreement',
      );
      await this.nav.navigateBack('/student/requests');
    } finally {
      this.saving.set(false);
    }
  }
}
