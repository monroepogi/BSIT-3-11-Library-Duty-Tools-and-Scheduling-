import { Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonInput,
  IonRefresher,
  IonRefresherContent,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import { AuthService } from '../../../core/auth.service';
import { OutboxRepository } from '../../../core/db/repositories';
import { SyncService } from '../../../core/sync/sync.service';
import { ThemeService } from '../../../core/theme.service';

@Component({
  selector: 'app-profile',
  templateUrl: './profile.page.html',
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
    IonIcon,
    IonInput,
    IonButton,
  ],
})
export class ProfilePage {
  readonly auth = inject(AuthService);
  readonly sync = inject(SyncService);
  readonly outbox = inject(OutboxRepository);
  readonly theme = inject(ThemeService);
  private readonly nav = inject(NavController);

  pinInput = '';

  validPin(): boolean {
    return /^\d{4,6}$/.test(this.pinInput.trim());
  }

  openMessages(): void {
    void this.nav.navigateForward('/messages');
  }

  openRequests(): void {
    void this.nav.navigateForward('/student/requests');
  }

  async savePin(): Promise<void> {
    if (!this.validPin()) return;
    await this.auth.setupOfflinePin(this.pinInput);
    this.pinInput = '';
  }

  lockNow(): void {
    this.auth.lockSession();
  }

  async syncNow(): Promise<void> {
    await this.sync.syncNow().catch(() => undefined);
  }

  dismissFailedOps(): void {
    void this.outbox.clearFailedOps();
  }

  async signOut(): Promise<void> {
    await this.auth.logout();
  }

  async handleRefresh(event: Event): Promise<void> {
    try {
      await this.sync.syncNow(true).catch(() => undefined);
    } finally {
      void (event as { target?: { complete?: () => void } }).target?.complete?.();
    }
  }
}
