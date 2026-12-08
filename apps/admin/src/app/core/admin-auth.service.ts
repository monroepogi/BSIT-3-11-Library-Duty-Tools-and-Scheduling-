import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ApiClient, type AuthSessionPort } from '@vits/shared-network';
import {
  type AuthTokensResponseDto,
  isApiErrorEnvelope,
  type LoginRequestDto,
  type LogoutRequestDto,
  type UserProfileDto,
  VitsApiError,
} from '@vits/shared-types';

const STORAGE_KEY = 'vits.admin.session.v1';

@Injectable({ providedIn: 'root' })
export class AdminAuthService implements AuthSessionPort {
  private readonly api = inject(ApiClient);
  private readonly router = inject(Router);

  private accessToken: string | null = null;
  private refreshToken: string | null = null;

  readonly currentUser = signal<UserProfileDto | null>(null);
  readonly sessionMessage = signal<string | null>(null);
  readonly isAuthenticated = computed(() => this.currentUser() !== null && this.accessToken !== null);
  readonly isAdmin = computed(() => this.currentUser()?.role === 'admin');

  constructor() {
    this.restoreSessionFromStorage();
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  getRefreshToken(): string | null {
    return this.refreshToken;
  }

  updateTokens(tokens: AuthTokensResponseDto): void {
    this.accessToken = tokens.accessToken;
    this.refreshToken = tokens.refreshToken;
    this.currentUser.set(tokens.user);
    this.sessionMessage.set(null);
    this.persistSessionToStorage(tokens);
  }

  onSessionInvalidated(reason: 'revoked' | 'expired'): void {
    this.clearMemorySession();
    this.sessionMessage.set(
      reason === 'revoked'
        ? 'Your session was revoked. Please sign in again.'
        : 'Your admin session expired. Please sign in again.',
    );
    void this.router.navigateByUrl('/login');
  }

  async login(email: string, password: string): Promise<UserProfileDto> {
    const res = await firstValueFrom(
      this.api.post<LoginRequestDto, AuthTokensResponseDto>(
        '/auth/login',
        { email: email.trim(), password, deviceName: 'Admin Web Browser' },
        { endpointGroup: 'identity', skipAuth: true },
      ),
    );
    this.updateTokens(res);
    return res.user;
  }

  async logout(): Promise<void> {
    try {
      if (this.accessToken) {
        await firstValueFrom(
          this.api.post<LogoutRequestDto, { revoked: boolean }>(
            '/auth/logout',
            { refreshToken: this.refreshToken ?? undefined },
            { endpointGroup: 'identity' },
          ),
        );
      }
    } catch {
      // Clear local session regardless of logout transport result
    } finally {
      this.clearMemorySession();
      await this.router.navigateByUrl('/login');
    }
  }

  extractErrorMessage(err: unknown): string {
    if (err instanceof VitsApiError) {
      return err.message;
    }
    if (isApiErrorEnvelope(err)) {
      return err.error.message;
    }
    if (err instanceof Error) return err.message;
    return 'Unable to reach the VITS server. Check your connection and try again.';
  }

  private clearMemorySession(): void {
    this.accessToken = null;
    this.refreshToken = null;
    this.currentUser.set(null);
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Ignore storage restrictions
      }
    }
  }

  private persistSessionToStorage(tokens: AuthTokensResponseDto): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          user: tokens.user,
        }),
      );
    } catch {
      // Ignore storage quota/restriction errors
    }
  }

  private restoreSessionFromStorage(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        accessToken?: unknown;
        refreshToken?: unknown;
        user?: UserProfileDto;
      };
      if (
        typeof parsed.accessToken === 'string' &&
        parsed.accessToken &&
        typeof parsed.refreshToken === 'string' &&
        parsed.user &&
        typeof parsed.user.id === 'string'
      ) {
        this.accessToken = parsed.accessToken;
        this.refreshToken = parsed.refreshToken;
        this.currentUser.set(parsed.user);
      }
    } catch {
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Ignore storage restrictions
      }
    }
  }
}
