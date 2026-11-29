import { HttpErrorResponse, type HttpInterceptorFn, HttpResponse } from '@angular/common/http';
import { inject } from '@angular/core';
import { type ApiErrorEnvelope } from '@vits/shared-types';
import { defer, of, switchMap, throwError, timer } from 'rxjs';
import { MockApiStore } from './mock-api.store';
import { MockChaosService } from './mock-chaos.service';
import { ENDPOINT_GROUP_TOKEN, ENVIRONMENT_CONFIG, SKIP_AUTH_TOKEN } from './tokens';

function emptyPayloadForUrl(url: string): unknown {
  if (url.includes('/me/shifts')) return { shifts: [] };
  if (url.includes('/tasks')) return { tasks: [] };
  if (url.includes('/requests/mine')) return { swapRequests: [], leaveRequests: [] };
  if (url.includes('/visitors')) return { visitors: [] };
  if (url.includes('/baggage')) return { baggage: [] };
  if (url.includes('/papers-borrowed')) return { papers: [] };
  return {};
}

/**
 * Optional Mock API Transport Adapter (dev/test only so production bundles tree-shake MockApiStore + fixtures).
 */
export const mockApiInterceptor: HttpInterceptorFn = (req, next) => {
  const env = inject(ENVIRONMENT_CONFIG);
  const group = req.context.get(ENDPOINT_GROUP_TOKEN);

  if (!env.useMockApi || !env.mockEndpoints[group]) {
    return next(req);
  }

  const chaos = inject(MockChaosService);
  const store = inject(MockApiStore);
  const correlationId = req.headers.get('X-Correlation-Id') ?? 'mock-corr';

  return defer(() => {
    if (chaos.forcedOffline()) {
      return throwError(
        () => new HttpErrorResponse({ status: 0, statusText: 'Forced Offline', url: req.url }),
      );
    }

    const isRefreshCall = req.url.endsWith('/v1/auth/refresh');
    const isHealthCall = req.url.endsWith('/v1/health');

    if (isRefreshCall && chaos.expireRefreshNext()) {
      chaos.expireRefreshNext.set(false);
      const envelope: ApiErrorEnvelope = {
        error: {
          code: 'AUTH_REFRESH_EXPIRED',
          message: 'Simulated refresh token expiry.',
          correlationId,
          timestamp: new Date().toISOString(),
        },
      };
      return throwError(() => new HttpErrorResponse({ status: 401, error: envelope, url: req.url }));
    }

    if (!req.context.get(SKIP_AUTH_TOKEN) && !isHealthCall && chaos.expireAccessNext()) {
      chaos.expireAccessNext.set(false);
      const envelope: ApiErrorEnvelope = {
        error: {
          code: 'AUTH_TOKEN_EXPIRED',
          message: 'Simulated 401 access token expiry.',
          correlationId,
          timestamp: new Date().toISOString(),
        },
      };
      return throwError(() => new HttpErrorResponse({ status: 401, error: envelope, url: req.url }));
    }

    const delayMs = chaos.slowTimeoutNext()
      ? env.requestTimeoutMs + 1500
      : chaos.latencyMs();
    if (chaos.slowTimeoutNext()) {
      chaos.slowTimeoutNext.set(false);
    }

    return timer(delayMs).pipe(
      switchMap(() => {
        if (!isHealthCall && chaos.failureRate() > 0 && Math.random() < chaos.failureRate()) {
          const envelope: ApiErrorEnvelope = {
            error: {
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Simulated transient 503 failure from Mock Lab.',
              correlationId,
              timestamp: new Date().toISOString(),
            },
          };
          return throwError(
            () => new HttpErrorResponse({ status: 503, error: envelope, url: req.url }),
          );
        }

        if (
          chaos.emptyStateOverride() &&
          req.method.toUpperCase() === 'GET' &&
          !isHealthCall &&
          !req.url.endsWith('/v1/auth/me') &&
          !req.url.includes('/me/hours-summary') &&
          !req.url.includes('/visitor-log/summary')
        ) {
          return of(new HttpResponse({ status: 200, body: emptyPayloadForUrl(req.url) }));
        }

        const rejectSync = chaos.rejectNextSyncOp();
        if (rejectSync && req.url.endsWith('/v1/sync/push')) {
          chaos.rejectNextSyncOp.set(false);
        }

        try {
          const response = store.dispatch(req, rejectSync);
          return of(response);
        } catch (err) {
          return throwError(() => err);
        }
      }),
    );
  });
};
