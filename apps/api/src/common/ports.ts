import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type {
  AttachmentMetaDto,
  InAppNotificationDto,
  InAppNotificationsResponseDto,
} from '@vits/shared-types';
import { DualSupabaseService } from '../database/dual-supabase.service';
import { VitsHttpException } from './api-error';

export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export interface StoragePort {
  putObject(input: {
    fileName: string;
    mimeType: string;
    contentBase64: string;
  }): AttachmentMetaDto;
  putReportObject(input: {
    fileName: string;
    mimeType: 'text/csv' | 'application/pdf';
    buffer: Buffer;
  }): AttachmentMetaDto;
  getObject(id: string): { meta: AttachmentMetaDto; buffer: Buffer } | undefined;
  createSignedUrl(id: string): string | null;
}

export interface DispatchedPushNotification extends InAppNotificationDto {
  sentAt: string;
}

export interface PushNotificationPort {
  notifyUser(
    userId: string,
    title: string,
    body: string,
    data?: Record<string, string>,
  ): Promise<void>;
}

@Injectable()
export class InMemoryStorageAdapter implements StoragePort {
  private readonly objects = new Map<string, { meta: AttachmentMetaDto; buffer: Buffer }>();
  private tableEnsured = false;

  constructor(@Optional() @Inject(DualSupabaseService) private readonly dualDb?: DualSupabaseService) {}

  private persistObjectToDb(meta: AttachmentMetaDto, contentBase64: string): void {
    if (process.env['NODE_ENV'] === 'test' || !this.dualDb?.isConfigured()) return;
    const sqlEnsure = !this.tableEnsured
      ? this.dualDb.writeWithMirror(
          `CREATE TABLE IF NOT EXISTS public.attachments (
             id TEXT PRIMARY KEY,
             file_name TEXT NOT NULL,
             mime_type TEXT NOT NULL,
             size_bytes INTEGER NOT NULL,
             content_base64 TEXT NOT NULL,
             created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
           )`,
          [],
        )
      : Promise.resolve();
    this.tableEnsured = true;
    void sqlEnsure
      .then(() =>
        this.dualDb?.writeWithMirror(
          `INSERT INTO public.attachments (id, file_name, mime_type, size_bytes, content_base64)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (id) DO NOTHING`,
          [meta.id, meta.fileName, meta.mimeType, meta.sizeBytes, contentBase64],
        ),
      )
      .catch(() => undefined);
  }

  putObject(input: {
    fileName: string;
    mimeType: string;
    contentBase64: string;
  }): AttachmentMetaDto {
    const mime = (input.mimeType ?? '').trim().toLowerCase();
    if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mime)) {
      throw new VitsHttpException(
        400,
        'ATTACHMENT_INVALID_TYPE',
        `Unsupported file type "${input.mimeType}". Allowed: PDF, JPEG, PNG, WEBP.`,
      );
    }

    const base64Clean = (input.contentBase64 ?? '').replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(base64Clean, 'base64');
    if (buffer.byteLength === 0) {
      throw new VitsHttpException(400, 'VALIDATION_ERROR', 'Attachment payload cannot be empty.');
    }
    if (buffer.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new VitsHttpException(
        400,
        'ATTACHMENT_TOO_LARGE',
        `Attachment exceeds maximum allowed size of ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB.`,
      );
    }

    const safeName = (input.fileName ?? 'attachment').trim().slice(0, 140) || 'attachment';
    const meta: AttachmentMetaDto = {
      id: `att-${randomUUID().slice(0, 12)}`,
      fileName: safeName,
      mimeType: mime,
      sizeBytes: buffer.byteLength,
    };
    this.objects.set(meta.id, { meta, buffer });
    this.persistObjectToDb(meta, base64Clean);
    return meta;
  }

  putReportObject(input: {
    fileName: string;
    mimeType: 'text/csv' | 'application/pdf';
    buffer: Buffer;
  }): AttachmentMetaDto {
    const safeName = (input.fileName ?? 'report').trim().slice(0, 140) || 'report';
    const meta: AttachmentMetaDto = {
      id: `exp-${randomUUID().slice(0, 12)}`,
      fileName: safeName,
      mimeType: input.mimeType,
      sizeBytes: input.buffer.byteLength,
    };
    this.objects.set(meta.id, { meta, buffer: input.buffer });
    return meta;
  }

  getObject(id: string): { meta: AttachmentMetaDto; buffer: Buffer } | undefined {
    return this.objects.get(id);
  }

  async getObjectAsync(id: string): Promise<{ meta: AttachmentMetaDto; buffer: Buffer } | undefined> {
    const cached = this.objects.get(id);
    if (cached) return cached;
    if (process.env['NODE_ENV'] === 'test' || !this.dualDb?.isConfigured()) {
      return undefined;
    }
    try {
      const res = await this.dualDb.query<Record<string, unknown>>(
        `SELECT id, file_name, mime_type, size_bytes, content_base64 FROM public.attachments WHERE id = $1 LIMIT 1`,
        [id],
      );
      const row = res.rows[0];
      if (!row) return undefined;
      const meta: AttachmentMetaDto = {
        id: String(row['id']),
        fileName: String(row['file_name']),
        mimeType: String(row['mime_type']),
        sizeBytes: Number(row['size_bytes']),
      };
      const buffer = Buffer.from(String(row['content_base64']), 'base64');
      const record = { meta, buffer };
      this.objects.set(meta.id, record);
      return record;
    } catch {
      return undefined;
    }
  }

  createSignedUrl(id: string): string | null {
    if (!this.objects.has(id)) return null;
    return `/v1/attachments/${id}/download?sig=inmem-${id}`;
  }
}

@Injectable()
export class FcmPushAdapter implements PushNotificationPort {
  private readonly logger = new Logger(FcmPushAdapter.name);
  readonly sentNotifications: DispatchedPushNotification[] = [];

  constructor(@Optional() @Inject(DualSupabaseService) private readonly dualDb?: DualSupabaseService) {}

  private usePostgres(): boolean {
    return process.env['NODE_ENV'] !== 'test' && Boolean(this.dualDb?.isConfigured());
  }

  async notifyUser(
    userId: string,
    title: string,
    body: string,
    data?: Record<string, string>,
  ): Promise<void> {
    const now = new Date().toISOString();
    const record: DispatchedPushNotification = {
      id: `ntf-${randomUUID().slice(0, 10)}`,
      userId,
      title,
      body,
      data,
      readAt: null,
      createdAt: now,
      sentAt: now,
    };
    this.sentNotifications.unshift(record);

    if (this.usePostgres() && this.dualDb) {
      await this.dualDb
        .writeWithMirror(
          `INSERT INTO public.notifications (id, user_id, title, body, data, read_at, created_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
           ON CONFLICT (id) DO NOTHING`,
          [record.id, record.userId, record.title, record.body, JSON.stringify(data ?? {}), null, now],
        )
        .catch((err) => {
          this.logger.warn(
            `Failed to persist in-app notification: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
  }

  async listForUser(userId: string): Promise<InAppNotificationsResponseDto> {
    if (this.usePostgres() && this.dualDb) {
      const res = await this.dualDb.query<Record<string, unknown>>(
        `SELECT id, user_id, title, body, data, read_at, created_at
         FROM public.notifications
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 50`,
        [userId],
      );
      const notifications: InAppNotificationDto[] = res.rows.map((r) => ({
        id: String(r['id']),
        userId: String(r['user_id']),
        title: String(r['title']),
        body: String(r['body']),
        data: (r['data'] as Record<string, string>) ?? {},
        readAt: r['read_at'] ? new Date(String(r['read_at'])).toISOString() : null,
        createdAt: new Date(String(r['created_at'])).toISOString(),
      }));
      return {
        notifications,
        unreadCount: notifications.filter((n) => n.readAt === null).length,
      };
    }

    const notifications = this.sentNotifications.filter((n) => n.userId === userId).slice(0, 50);
    return {
      notifications,
      unreadCount: notifications.filter((n) => n.readAt === null).length,
    };
  }

  async markRead(userId: string, id: string): Promise<{ updated: boolean }> {
    const now = new Date().toISOString();
    const local = this.sentNotifications.find((n) => n.id === id && n.userId === userId);
    if (local && local.readAt === null) {
      local.readAt = now;
    }

    if (this.usePostgres() && this.dualDb) {
      await this.dualDb.writeWithMirror(
        `UPDATE public.notifications
         SET read_at = COALESCE(read_at, $3)
         WHERE id = $1 AND user_id = $2`,
        [id, userId, now],
      );
      return { updated: true };
    }

    return { updated: Boolean(local) };
  }

  async markAllRead(userId: string): Promise<{ updatedCount: number }> {
    const now = new Date().toISOString();
    let localUpdated = 0;
    for (const n of this.sentNotifications) {
      if (n.userId === userId && n.readAt === null) {
        n.readAt = now;
        localUpdated += 1;
      }
    }

    if (this.usePostgres() && this.dualDb) {
      const countRes = await this.dualDb.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM public.notifications WHERE user_id = $1 AND read_at IS NULL`,
        [userId],
      );
      const count = countRes.rows[0]?.cnt ?? 0;
      if (count > 0) {
        await this.dualDb.writeWithMirror(
          `UPDATE public.notifications SET read_at = $2 WHERE user_id = $1 AND read_at IS NULL`,
          [userId, now],
        );
      }
      return { updatedCount: count };
    }

    return { updatedCount: localUpdated };
  }
}

@Injectable()
export class SupabaseStorageAdapter extends InMemoryStorageAdapter implements StoragePort {
  private readonly supabaseUrl = (process.env['SUPABASE_URL'] ?? '').trim().replace(/\/$/, '');
  private readonly serviceKey = (
    process.env['SUPABASE_SECRET_KEY'] ??
    process.env['SUPABASE_SERVICE_ROLE_KEY'] ??
    ''
  ).trim();
  private readonly bucket = (process.env['SUPABASE_STORAGE_BUCKET'] ?? 'vits-private').trim();

  isSupabaseConfigured(): boolean {
    return Boolean(this.supabaseUrl && this.serviceKey);
  }

  private buildAuthHeaders(): Record<string, string> {
    const headers: Record<string, string> = { apikey: this.serviceKey };
    if (!this.serviceKey.startsWith('sb_secret_')) {
      headers['Authorization'] = `Bearer ${this.serviceKey}`;
    }
    return headers;
  }

  async uploadToPrivateBucket(input: {
    objectPath: string;
    mimeType: string;
    buffer: Buffer;
  }): Promise<{ path: string; signedUrl: string | null }> {
    if (!this.isSupabaseConfigured()) {
      return { path: `in-memory://${input.objectPath}`, signedUrl: null };
    }
    const authHeaders = this.buildAuthHeaders();
    const uploadRes = await fetch(
      `${this.supabaseUrl}/storage/v1/object/${this.bucket}/${input.objectPath}`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': input.mimeType,
          'x-upsert': 'true',
        },
        body: new Uint8Array(input.buffer),
      },
    );
    if (!uploadRes.ok) {
      throw new VitsHttpException(
        502,
        'INTERNAL_SERVER_ERROR',
        `Supabase Storage upload failed (${uploadRes.status}).`,
      );
    }
    const signRes = await fetch(
      `${this.supabaseUrl}/storage/v1/object/sign/${this.bucket}/${input.objectPath}`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ expiresIn: 300 }),
      },
    );
    if (!signRes.ok) {
      return { path: input.objectPath, signedUrl: null };
    }
    const signedBody = (await signRes.json()) as { signedURL?: string };
    return {
      path: input.objectPath,
      signedUrl: signedBody.signedURL ? `${this.supabaseUrl}/storage/v1${signedBody.signedURL}` : null,
    };
  }
}
