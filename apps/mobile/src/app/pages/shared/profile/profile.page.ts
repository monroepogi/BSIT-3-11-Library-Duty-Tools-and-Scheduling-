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
  IonTitle,
  IonToolbar,
} from '@ionic/angular';
import { AuthService } from '../../../core/auth.service';
import { OutboxRepository } from '../../../core/db/repositories';
import { SyncService } from '../../../core/sync/sync.service';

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
    IonIcon,
    IonInput,
    IonButton,
  ],
})
export class ProfilePage {
  readonly auth = inject(AuthService);
  readonly sync = inject(SyncService);
  readonly outbox = inject(OutboxRepository);

  pinInput = '';

  async savePin(): Promise<void> {
    if (this.pinInput.trim().length < 4) return;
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
}
