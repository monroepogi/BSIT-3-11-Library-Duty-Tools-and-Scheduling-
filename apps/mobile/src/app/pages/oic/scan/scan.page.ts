import { Component, ElementRef, OnDestroy, ViewChild, inject, signal } from '@angular/core';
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
  IonTextarea,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import { firstValueFrom } from 'rxjs';
import { ApiClient } from '@vits/shared-network';
import { signOicAttendanceReceipt, verifyStudentQrPayload } from '@vits/shared-crypto';
import {
  getLibraryDateString,
  type DutyCertificateDto,
  type IssueDutyCertRequestDto,
  type StudentQrPayloadDto,
  type TrustPublicKeyDto,
} from '@vits/shared-types';
import { AuthService } from '../../../core/auth.service';
import {
  OutboxRepository,
  ShiftsRepository,
  TrustCacheRepository,
} from '../../../core/db/repositories';
import { QrScannerService } from '../../../core/qr-scanner.service';
import { SecureVaultService } from '../../../core/secure-vault.service';
import { SyncService } from '../../../core/sync/sync.service';

function currentManilaHHmm(nowMs = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Manila',
  }).formatToParts(new Date(nowMs));
  const hh = parts.find((p) => p.type === 'hour')?.value ?? '09';
  const mm = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${hh === '24' ? '00' : hh}:${mm}`;
}

@Component({
  selector: 'app-scan',
  templateUrl: './scan.page.html',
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
    IonTextarea,
    IonButton,
    IonIcon,
  ],
})
export class ScanPage implements OnDestroy {
  @ViewChild('cameraVideo') cameraVideo?: ElementRef<HTMLVideoElement>;

  readonly auth = inject(AuthService);
  readonly scanner = inject(QrScannerService);
  private readonly api = inject(ApiClient, { optional: true });
  private readonly vault = inject(SecureVaultService);
  private readonly trustRepo = inject(TrustCacheRepository);
  private readonly shiftsRepo = inject(ShiftsRepository);
  private readonly outboxRepo = inject(OutboxRepository);
  private readonly sync = inject(SyncService);
  private readonly nav = inject(NavController);

  mode: 'IN' | 'OUT' = 'IN';
  pastedPayload = '';
  customTime = currentManilaHHmm();
  readonly cameraActive = signal(false);
  readonly showManual = signal(false);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);

  ionViewWillEnter(): void {
    this.customTime = currentManilaHHmm();
    this.error.set(null);
    void this.sync.syncNow().catch(() => undefined);
  }

  ionViewWillLeave(): void {
    this.stopCamera();
  }

  ngOnDestroy(): void {
    this.stopCamera();
  }

  toggleManual(): void {
    this.showManual.set(!this.showManual());
  }

  resetTimeToNow(): void {
    this.customTime = currentManilaHHmm();
  }

  async openCamera(): Promise<void> {
    this.error.set(null);

    if (this.cameraActive()) {
      this.stopCamera();
      return;
    }

    if (this.scanner.nativeCameraAvailable) {
      const raw = await this.scanner.scanRawText();
      if (raw) {
        this.pastedPayload = raw;
        await this.verifyAndRecord();
        return;
      }
    }

    const videoEl = this.cameraVideo?.nativeElement;
    if (!videoEl) {
      this.error.set('Camera viewfinder not ready yet.');
      return;
    }

    const started = await this.scanner.startLiveCamera(
      videoEl,
      (raw) => {
        this.cameraActive.set(false);
        this.pastedPayload = raw;
        void this.verifyAndRecord();
      },
      (msg) => {
        this.cameraActive.set(false);
        this.error.set(msg);
      },
    );
    this.cameraActive.set(started);
  }

  stopCamera(): void {
    this.scanner.stopCamera();
    this.cameraActive.set(false);
    const videoEl = this.cameraVideo?.nativeElement;
    if (videoEl) {
      videoEl.srcObject = null;
    }
  }

  async verifyAndRecord(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.stopCamera();

    try {
      const oicUser = this.auth.currentUser();
      if (!oicUser) {
        await this.failAndReturn('Not signed in.');
        return;
      }

      let parsed: StudentQrPayloadDto;
      try {
        parsed = JSON.parse(this.pastedPayload.trim()) as StudentQrPayloadDto;
      } catch {
        await this.failAndReturn('Invalid QR JSON format.');
        return;
      }

      let trustKeys = await this.trustRepo.getKeys();
      const missingKid = parsed?.cert?.kid && !trustKeys.some((k) => k.kid === parsed.cert.kid);
      if ((trustKeys.length === 0 || missingKid) && this.api && !this.auth.isOffline()) {
        try {
          const keysRes = await firstValueFrom(
            this.api.get<{ keys: TrustPublicKeyDto[] }>('/trust/keys', {
              endpointGroup: 'identity',
              skipAuth: true,
            }),
          );
          await this.trustRepo.setKeys(keysRes.keys);
          trustKeys = keysRes.keys;
        } catch {
          // Keep cached trust keys on transient error
        }
      }

      const nowMs = Date.now();
      const qrCheck = verifyStudentQrPayload(parsed, trustKeys, nowMs, 90_000);
      if (!qrCheck.valid) {
        await this.failAndReturn(qrCheck.reason ?? 'Invalid or expired QR code.');
        return;
      }

      if (parsed.cert.studentId === oicUser.id) {
        await this.failAndReturn('An OIC cannot scan their own student QR.');
        return;
      }

      const studentId = parsed.cert.studentId;
      const studentName = parsed.cert.studentName;
      const todayIso = getLibraryDateString(new Date(nowMs), 'Asia/Manila');
      let inProgressShift = this.shiftsRepo
        .shifts()
        .find((s) => s.userId === studentId && s.status === 'in_progress');
      if (this.mode === 'OUT' && !inProgressShift && !this.auth.isOffline()) {
        await this.sync.syncNow().catch(() => undefined);
        inProgressShift = this.shiftsRepo
          .shifts()
          .find((s) => s.userId === studentId && s.status === 'in_progress');
      }

      if (this.mode === 'IN' && inProgressShift) {
        await this.failAndReturn(`${studentName} is already clocked in.`);
        return;
      }
      if (this.mode === 'OUT' && !inProgressShift) {
        await this.failAndReturn(`${studentName} is not currently clocked in.`);
        return;
      }

      let scheduledShift =
        this.shiftsRepo
          .shifts()
          .find((s) => s.userId === studentId && s.status === 'scheduled' && s.shiftDate === todayIso) ??
        this.shiftsRepo.shifts().find((s) => s.userId === studentId && s.status === 'scheduled');
      if (this.mode === 'IN' && !scheduledShift && !this.auth.isOffline()) {
        await this.sync.syncNow().catch(() => undefined);
        scheduledShift =
          this.shiftsRepo
            .shifts()
            .find((s) => s.userId === studentId && s.status === 'scheduled' && s.shiftDate === todayIso) ??
          this.shiftsRepo.shifts().find((s) => s.userId === studentId && s.status === 'scheduled');
      }
      if (this.mode === 'IN' && !scheduledShift) {
        await this.failAndReturn(`${studentName} has no scheduled shift to clock in.`);
        return;
      }
      const existingShift = this.mode === 'OUT' ? inProgressShift : scheduledShift;

      let oicCert = await this.vault.getOicDutyCert(oicUser.id);
      if (!oicCert && this.api && !this.auth.isOffline()) {
        try {
          const deviceId = await this.vault.getOrCreateDeviceId();
          const keypair = await this.vault.getOrCreateDeviceKeypair(oicUser.id);
          const shiftId = existingShift?.id ?? this.shiftsRepo.shifts()[0]?.id ?? 'default';
          const sectionId = oicUser.sectionIds[0] ?? 'sec-periodicals';
          oicCert = await firstValueFrom(
            this.api.post<IssueDutyCertRequestDto, DutyCertificateDto>(
              '/oic/duty-certificates',
              { shiftId, sectionId, deviceId, oicDevicePubkey: keypair.publicKeyB64 },
              { endpointGroup: 'identity' },
            ),
          );
          await this.vault.saveOicDutyCert(oicUser.id, oicCert);
        } catch {
          // Fall back to missing cert error below
        }
      }
      if (!oicCert) {
        await this.failAndReturn('No cached OIC Duty Certificate.');
        return;
      }

      const oicKeypair = await this.vault.getOrCreateDeviceKeypair(oicUser.id);
      const bootId = await this.vault.getBootId();
      const oicMonoMs = this.vault.getMonotonicMs();

      const receipt = signOicAttendanceReceipt(oicCert, parsed, this.mode, oicKeypair.privateKeyB64, {
        oicTs: nowMs,
        oicMonoMs,
        bootId,
      });

      const effectiveTimeIso = this.buildEffectiveTimeIso(this.customTime, nowMs);
      const entityId =
        (await this.shiftsRepo.applyLocalAttendance(
          studentId,
          oicCert.sectionId,
          this.mode,
          effectiveTimeIso,
        )) ??
        existingShift?.id ??
        oicCert.shiftId;

      const actionLabel = this.mode === 'IN' ? 'Time-In' : 'Time-Out';
      const queuedOp = await this.outboxRepo.enqueue({
        entityType: 'shift',
        entityId,
        type: 'attendance.scan',
        label: `${studentName} — ${actionLabel}`,
        payload: { receipt, overrideTimeIso: effectiveTimeIso },
      });

      let syncedToServer = false;
      if (!this.auth.isOffline()) {
        await this.sync.syncNow().catch(() => undefined);
        const failed = this.sync.failedOps().find((f) => f.opId === queuedOp.opId);
        if (failed) {
          await this.failAndReturn(failed.lastError ?? 'Server rejected attendance scan.');
          return;
        }
        const entry = this.outboxRepo.entries().find((e) => e.opId === queuedOp.opId);
        syncedToServer = !entry || entry.status === 'done';
      }

      const formattedTime = this.formatTimeLabel(effectiveTimeIso);
      await this.auth.notify(
        syncedToServer
          ? `${studentName} — ${actionLabel} successful (${formattedTime})`
          : `${studentName} — ${actionLabel} queued offline (${formattedTime})`,
      );
      this.pastedPayload = '';
      this.showManual.set(false);
      this.returnToPrevious();
    } finally {
      this.busy.set(false);
    }
  }

  private async failAndReturn(reason: string): Promise<void> {
    this.error.set(reason);
    await this.auth.notify(`Scan failed: ${reason}`);
    this.pastedPayload = '';
    this.showManual.set(false);
    this.returnToPrevious();
  }

  private returnToPrevious(): void {
    this.stopCamera();
    void this.nav.navigateBack('/oic/home');
  }

  private buildEffectiveTimeIso(hhmm: string, fallbackMs: number): string {
    const clean = hhmm.trim();
    if (!/^\d{2}:\d{2}$/.test(clean)) {
      return new Date(fallbackMs).toISOString();
    }
    const todayIso = getLibraryDateString(new Date(fallbackMs), 'Asia/Manila');
    const parsedMs = Date.parse(`${todayIso}T${clean}:00+08:00`);
    return Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : new Date(fallbackMs).toISOString();
  }

  private formatTimeLabel(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'Asia/Manila',
    }).format(d);
  }
}
