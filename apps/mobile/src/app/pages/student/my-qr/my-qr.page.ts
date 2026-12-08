import { AfterViewInit, Component, ElementRef, OnDestroy, ViewChild, inject, signal } from '@angular/core';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import { firstValueFrom } from 'rxjs';
import { ApiClient } from '@vits/shared-network';
import { generateNonceHex, signStudentQrPayload } from '@vits/shared-crypto';
import { getLibraryDateString, type IssueStudentPassCertRequestDto, type StudentPassCertificateDto, type TrustPublicKeyDto } from '@vits/shared-types';
import QRCode from 'qrcode';
import { AuthService } from '../../../core/auth.service';
import { ShiftsRepository, TrustCacheRepository } from '../../../core/db/repositories';
import { SecureVaultService } from '../../../core/secure-vault.service';
import { SyncService } from '../../../core/sync/sync.service';

@Component({
  selector: 'app-my-qr',
  templateUrl: './my-qr.page.html',
  standalone: true,
  imports: [IonHeader, IonToolbar, IonButtons, IonBackButton, IonTitle, IonContent, IonButton],
})
export class MyQrPage implements AfterViewInit, OnDestroy {
  readonly auth = inject(AuthService);
  private readonly api = inject(ApiClient, { optional: true });
  private readonly vault = inject(SecureVaultService);
  private readonly trustRepo = inject(TrustCacheRepository);
  private readonly shiftsRepo = inject(ShiftsRepository);
  private readonly sync = inject(SyncService);
  private readonly nav = inject(NavController);

  @ViewChild('qrCanvas') qrCanvas?: ElementRef<HTMLCanvasElement>;

  readonly seconds = signal(30);
  readonly qrJson = signal('');
  readonly error = signal<string | null>(null);
  private timer?: ReturnType<typeof setInterval>;
  private pollTimer?: ReturnType<typeof setInterval>;
  private baselineByShiftId = new Map<
    string,
    { status: string; checkInAt: string | null; checkOutAt: string | null }
  >();
  private leavingOnScan = false;

  ngAfterViewInit(): void {
    if (this.qrJson()) {
      void this.renderCanvas(this.qrJson());
    }
  }

  ionViewWillEnter(): void {
    this.leavingOnScan = false;
    this.captureBaselineAttendance();
    void this.regenerate();
    this.start();
    this.startScanPoll();
  }

  ionViewWillLeave(): void {
    this.stop();
  }

  ngOnDestroy(): void {
    this.stop();
  }

  async regenerate(): Promise<void> {
    await this.auth.ensureInitialized();
    const user = this.auth.currentUser();
    if (!user) {
      this.error.set('Not signed in.');
      return;
    }

    const keypair = await this.vault.getOrCreateDeviceKeypair(user.id);
    let cert = await this.vault.getStudentPassCert(user.id);
    if (!cert && this.api && !this.auth.isOffline()) {
      try {
        const deviceId = await this.vault.getOrCreateDeviceId();
        const [keysRes, passCert] = await Promise.all([
          firstValueFrom(
            this.api.get<{ keys: TrustPublicKeyDto[] }>('/trust/keys', {
              endpointGroup: 'identity',
              skipAuth: true,
            }),
          ),
          firstValueFrom(
            this.api.post<IssueStudentPassCertRequestDto, StudentPassCertificateDto>(
              '/student/pass-certificates',
              { deviceId, studentDevicePubkey: keypair.publicKeyB64 },
              { endpointGroup: 'identity' },
            ),
          ),
        ]);
        await this.trustRepo.setKeys(keysRes.keys);
        await this.vault.saveStudentPassCert(user.id, passCert);
        cert = passCert;
      } catch {
        // Fall back to cached pass cert error below
      }
    }

    if (!cert) {
      this.error.set('No cached Student Pass Certificate. Connect once while online.');
      return;
    }

    const payload = signStudentQrPayload(cert, keypair.privateKeyB64, Date.now(), generateNonceHex(12));
    const serialized = JSON.stringify(payload);

    this.error.set(null);
    this.qrJson.set(serialized);
    this.seconds.set(30);

    await new Promise((resolve) => setTimeout(resolve, 0));
    await this.renderCanvas(serialized);
  }

  async copyPayload(): Promise<void> {
    const text = this.qrJson();
    if (!text) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
    }
    await this.auth.notify('Signed QR payload copied');
  }

  private async renderCanvas(serialized: string): Promise<void> {
    const canvas = this.qrCanvas?.nativeElement;
    if (!canvas) return;
    await QRCode.toCanvas(canvas, serialized, {
      width: 240,
      margin: 1,
      errorCorrectionLevel: 'M',
    });
  }

  private captureBaselineAttendance(): void {
    this.baselineByShiftId.clear();
    for (const shift of this.studentActiveShifts()) {
      this.baselineByShiftId.set(shift.id, {
        status: shift.status,
        checkInAt: shift.attendance.checkInAt ?? null,
        checkOutAt: shift.attendance.checkOutAt ?? null,
      });
    }
  }

  private studentActiveShifts() {
    const uid = this.auth.currentUser()?.id;
    return this.shiftsRepo.shifts().filter((s) => s.userId === uid && s.status !== 'cancelled');
  }

  currentStudentShift() {
    const uid = this.auth.currentUser()?.id;
    const today = getLibraryDateString(new Date(), 'Asia/Manila');
    return this.shiftsRepo
      .shifts()
      .find((s) => s.userId === uid && s.shiftDate === today && s.status !== 'cancelled');
  }

  private start(): void {
    this.stopCountdown();
    this.timer = setInterval(() => {
      const next = this.seconds() - 1;
      if (next <= 0) {
        void this.regenerate();
      } else {
        this.seconds.set(next);
      }
    }, 1000);
  }

  private startScanPoll(): void {
    this.stopPoll();
    this.pollTimer = setInterval(() => {
      if (this.leavingOnScan || this.auth.isOffline() || !this.auth.isAuthenticated()) {
        return;
      }
      void this.checkScanOutcome();
    }, 3000);
  }

  private async checkScanOutcome(): Promise<void> {
    await this.sync.syncNow().catch(() => undefined);
    if (this.leavingOnScan) return;

    for (const latest of this.studentActiveShifts()) {
      const prev = this.baselineByShiftId.get(latest.id);
      const checkedOutNow =
        (prev && latest.attendance.checkOutAt && latest.attendance.checkOutAt !== prev.checkOutAt) ||
        (!prev &&
          latest.attendance.checkOutAt &&
          Math.abs(Date.now() - Date.parse(latest.attendance.checkOutAt)) < 180_000);
      if (checkedOutNow) {
        this.leavingOnScan = true;
        this.stop();
        await this.auth.notify('Time-Out successful!');
        void this.nav.navigateBack('/student/home');
        return;
      }

      const checkedInNow =
        (prev &&
          ((latest.attendance.checkInAt && latest.attendance.checkInAt !== prev.checkInAt) ||
            (latest.status === 'in_progress' && prev.status !== 'in_progress'))) ||
        (!prev && latest.status === 'in_progress');
      if (checkedInNow) {
        this.leavingOnScan = true;
        this.stop();
        await this.auth.notify('Time-In successful!');
        void this.nav.navigateBack('/student/home');
        return;
      }
    }
  }

  private stopCountdown(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private stopPoll(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private stop(): void {
    this.stopCountdown();
    this.stopPoll();
  }
}
