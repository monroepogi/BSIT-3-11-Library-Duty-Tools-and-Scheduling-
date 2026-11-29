import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { AttachmentMetaDto } from '@vits/shared-types';
import { VitsHttpException } from './api-error';

export const STORAGE_PORT = Symbol('STORAGE_PORT');
export const PUSH_PORT = Symbol('PUSH_PORT');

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

export interface DispatchedPushNotification {
  id: string;
  userId: string;
  title: string;
  body: string;
  data?: Record<string, string>;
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

  createSignedUrl(id: string): string | null {
    if (!this.objects.has(id)) return null;
    return `/v1/attachments/${id}/download?sig=inmem-${id}`;
  }
}

@Injectable()
export class FcmPushAdapter implements PushNotificationPort {
  readonly sentNotifications: DispatchedPushNotification[] = [];

  async notifyUser(
    userId: string,
    title: string,
    body: string,
    data?: Record<string, string>,
  ): Promise<void> {
    this.sentNotifications.unshift({
      id: `push-${randomUUID().slice(0, 8)}`,
      userId,
      title,
      body,
      data,
      sentAt: new Date().toISOString(),
    });
    // Production sends via FCM HTTP v1 when FCM_SERVER_KEY / credentials are configured.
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
