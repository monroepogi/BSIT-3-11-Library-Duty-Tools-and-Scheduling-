import { Injectable, computed, inject, signal } from '@angular/core';
import { ApiClient } from '@vits/shared-network';
import type { InAppNotificationDto, InAppNotificationsResponseDto } from '@vits/shared-types';
import { firstValueFrom } from 'rxjs';
import { AuthService } from './auth.service';

@Injectable({ providedIn: 'root' })
export class NotificationsService {
  private readonly api = inject(ApiClient);
  private readonly auth = inject(AuthService);

  readonly notifications = signal<InAppNotificationDto[]>([]);
  readonly unreadCount = computed(
    () => this.notifications().filter((n) => n.readAt === null).length,
  );

  async refresh(): Promise<void> {
    if (!this.auth.currentUser() || this.auth.isOffline()) return;
    try {
      const res = await firstValueFrom(
        this.api.get<InAppNotificationsResponseDto>('/notifications', { endpointGroup: 'identity' }),
      );
      this.notifications.set(res.notifications ?? []);
    } catch {
      // Offline / transient network errors stay silent so cached views never break
    }
  }

  async markRead(id: string): Promise<void> {
    const now = new Date().toISOString();
    this.notifications.update((list) =>
      list.map((n) => (n.id === id && !n.readAt ? { ...n, readAt: now } : n)),
    );
    if (this.auth.isOffline()) return;
    try {
      await firstValueFrom(
        this.api.patch<Record<string, never>, { updated: boolean }>(
          `/notifications/${id}/read`,
          {},
          { endpointGroup: 'identity' },
        ),
      );
    } catch {
      // Best-effort sync
    }
  }

  async markAllRead(): Promise<void> {
    const now = new Date().toISOString();
    this.notifications.update((list) => list.map((n) => (n.readAt ? n : { ...n, readAt: now })));
    if (this.auth.isOffline()) return;
    try {
      await firstValueFrom(
        this.api.post<Record<string, never>, { updatedCount: number }>(
          '/notifications/read-all',
          {},
          { endpointGroup: 'identity' },
        ),
      );
    } catch {
      // Best-effort sync
    }
  }
}
