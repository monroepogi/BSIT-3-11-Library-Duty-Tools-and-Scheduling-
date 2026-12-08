import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  generateEd25519Keypair,
  signOicAttendanceReceipt,
  signStudentQrPayload,
} from '@vits/shared-crypto';
import type {
  AuthTokensResponseDto,
  DutyCertificateDto,
  StudentPassCertificateDto,
  SyncPullResponseDto,
  SyncPushResponseDto,
} from '@vits/shared-types';
import { AppModule } from './app.module';
import { FcmPushAdapter } from './common/ports';
import { configureVitsApp } from './main';
import { DEMO_API_PASSWORD, InMemoryApiStore } from './repositories/in-memory.store';

describe('VITS API E2E (Phases 3–5: Identity, Trust, Sync, Roster & Tasks)', () => {
  let app: INestApplication;
  let store: InMemoryApiStore;
  let jwtService: JwtService;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    if (process.env['VITS_E2E_LIVE_DB'] !== 'true') {
      process.env['DATABASE_URL_PRIMARY'] = '';
      process.env['DATABASE_URL_BACKUP'] = '';
      process.env['SUPABASE_URL'] = '';
      process.env['SUPABASE_SECRET_KEY'] = '';
      process.env['SUPABASE_SERVICE_ROLE_KEY'] = '';
    }
    app = await NestFactory.create(AppModule, { logger: false });
    await configureVitsApp(app, false);
    await app.init();

    store = app.get(InMemoryApiStore);
    jwtService = app.get(JwtService);
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /v1/health responds unauthenticated', async () => {
    const res = await request(app.getHttpServer()).get('/v1/health').expect(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.database).toBeTruthy();
    expect(['in-memory', 'postgres']).toContain(res.body.database.mode);
  });

  it('rejects wrong password, admin on mobile client, expired JWT, and student on OIC routes', async () => {
    // Wrong password
    const badPw = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .set('X-Client-Id', 'mobile')
      .send({ email: 'student@university.edu', password: 'WrongPassword!' })
      .expect(401);
    expect(badPw.body.error.code).toBe('AUTH_INVALID_CREDENTIALS');

    // Admin rejected on mobile client id
    const adminMobile = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .set('X-Client-Id', 'mobile')
      .send({ email: 'admin@university.edu', password: DEMO_API_PASSWORD })
      .expect(403);
    expect(adminMobile.body.error.code).toBe('AUTH_FORBIDDEN_CLIENT');

    // Student login succeeds on mobile
    const stuLogin = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .set('X-Client-Id', 'mobile')
      .send({ email: 'student@university.edu', password: DEMO_API_PASSWORD })
      .expect(200);
    const stuTokens = stuLogin.body as AuthTokensResponseDto;
    expect(stuTokens.user.role).toBe('student');

    // Student calling OIC route gets 403
    const oicRosterRes = await request(app.getHttpServer())
      .get('/v1/oic/section-roster')
      .set('Authorization', `Bearer ${stuTokens.accessToken}`)
      .expect(403);
    expect(oicRosterRes.body.error.code).toBe('AUTH_INSUFFICIENT_ROLE');

    // Expired access token gets 401
    const expiredJwt = await jwtService.signAsync(
      { sub: stuTokens.user.id, role: 'student', sid: 'expired-sid', clientId: 'mobile' },
      { secret: store.config.jwtAccessSecret, expiresIn: -10 },
    );
    const expRes = await request(app.getHttpServer())
      .get('/v1/auth/me')
      .set('Authorization', `Bearer ${expiredJwt}`)
      .expect(401);
    expect(expRes.body.error.code).toBe('AUTH_TOKEN_EXPIRED');
  });

  it('rotates refresh token cleanly and revokes entire session family on reuse', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .set('X-Client-Id', 'mobile')
      .send({ email: 'student@university.edu', password: DEMO_API_PASSWORD })
      .expect(200);
    const initial = loginRes.body as AuthTokensResponseDto;

    // First refresh succeeds and issues new pair
    const rotatedRes = await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refreshToken: initial.refreshToken })
      .expect(200);
    const rotated = rotatedRes.body as AuthTokensResponseDto;
    expect(rotated.refreshToken).not.toBe(initial.refreshToken);

    // Presenting old refresh token again triggers family-wide revocation
    const reuseRes = await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refreshToken: initial.refreshToken })
      .expect(401);
    expect(reuseRes.body.error.code).toBe('AUTH_REFRESH_REUSED');

    // Even the newer token in the same family is now revoked
    await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refreshToken: rotated.refreshToken })
      .expect(401);
  });

  it('executes trust certs, offline dual-signed QR sync push idempotency, discrepancy logging, pull, roster & tasks', async () => {
    // 1. Login Student and OIC
    const stuLogin = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .set('X-Client-Id', 'mobile')
      .send({ email: 'student@university.edu', password: DEMO_API_PASSWORD })
      .expect(200);
    const stuAuth = stuLogin.body as AuthTokensResponseDto;

    const oicLogin = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .set('X-Client-Id', 'mobile')
      .send({ email: 'oic@university.edu', password: DEMO_API_PASSWORD })
      .expect(200);
    const oicAuth = oicLogin.body as AuthTokensResponseDto;

    // 2. Issue Student Pass Cert & OIC Duty Cert
    const studentKeys = generateEd25519Keypair();
    const oicKeys = generateEd25519Keypair();

    const passRes = await request(app.getHttpServer())
      .post('/v1/student/pass-certificates')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ deviceId: 'stu-dev-1', studentDevicePubkey: studentKeys.publicKeyB64 })
      .expect(201);
    const studentCert = passRes.body as StudentPassCertificateDto;

    const dutyRes = await request(app.getHttpServer())
      .post('/v1/oic/duty-certificates')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({
        shiftId: 'shf-today-maria',
        sectionId: 'sec-reserve',
        deviceId: 'oic-dev-1',
        oicDevicePubkey: oicKeys.publicKeyB64,
      })
      .expect(201);
    const oicCert = dutyRes.body as DutyCertificateDto;

    // 3. Generate valid Student QR & OIC co-signed receipt
    const now = Date.now();
    const validQr = signStudentQrPayload(studentCert, studentKeys.privateKeyB64, now, 'nonce-e2e-1');
    const validReceipt = signOicAttendanceReceipt(oicCert, validQr, 'IN', oicKeys.privateKeyB64, {
      oicTs: now,
      oicMonoMs: 50_000,
      bootId: 'boot-oic-1',
    });

    const pushBody = {
      batchId: 'batch-e2e-1',
      deviceId: 'oic-dev-1',
      clientSentWallTs: new Date(now).toISOString(),
      clientSentMonoMs: 50_500,
      bootId: 'boot-oic-1',
      ops: [
        {
          opId: 'op-att-1',
          type: 'attendance.scan',
          entityId: 'shf-today-maria',
          payload: { receipt: validReceipt },
          createdWallTs: new Date(now).toISOString(),
          createdMonoMs: 50_000,
          bootId: 'boot-oic-1',
        },
      ],
    };

    const push1 = await request(app.getHttpServer())
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send(pushBody)
      .expect(200);
    expect((push1.body as SyncPushResponseDto).results[0].status).toBe('applied');

    // Artificial Time-Out override records custom timestamp without triggering clock_drift
    const outQr = signStudentQrPayload(studentCert, studentKeys.privateKeyB64, now, 'nonce-e2e-out');
    const outReceipt = signOicAttendanceReceipt(oicCert, outQr, 'OUT', oicKeys.privateKeyB64, {
      oicTs: now,
      oicMonoMs: 50_100,
      bootId: 'boot-oic-1',
    });
    const customOutIso = new Date(now + 4 * 3600_000).toISOString();
    const discBeforeOverride = store.discrepancies.length;
    const overrideRes = await request(app.getHttpServer())
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({
        batchId: 'batch-e2e-override',
        deviceId: 'oic-dev-1',
        clientSentWallTs: new Date(now).toISOString(),
        clientSentMonoMs: 50_600,
        bootId: 'boot-oic-1',
        ops: [
          {
            opId: 'op-att-override-out',
            type: 'attendance.scan',
            entityId: 'shf-today-maria',
            payload: { receipt: outReceipt, overrideTimeIso: customOutIso },
            createdWallTs: new Date(now).toISOString(),
            createdMonoMs: 50_100,
            bootId: 'boot-oic-1',
          },
        ],
      })
      .expect(200);
    expect((overrideRes.body as SyncPushResponseDto).results[0].status).toBe('applied');
    expect(store.discrepancies.length).toBe(discBeforeOverride);
    expect(store.shifts.find((s) => s.id === 'shf-today-maria')?.attendance.checkOutAt).toBe(customOutIso);

    // Replaying the exact same push is idempotent (duplicate -> no-op)
    const push2 = await request(app.getHttpServer())
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send(pushBody)
      .expect(200);
    expect((push2.body as SyncPushResponseDto).results[0].status).toBe('duplicate');

    // 4. Tampered QR signature creates a discrepancy and rejects the op
    const initialDiscCount = store.discrepancies.length;
    const tamperedReceipt = {
      ...validReceipt,
      studentQr: { ...validQr, nonce: 'tampered-nonce' },
    };
    const tamperRes = await request(app.getHttpServer())
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({
        ...pushBody,
        batchId: 'batch-e2e-tamper',
        ops: [
          {
            ...pushBody.ops[0],
            opId: 'op-att-tamper',
            payload: { receipt: tamperedReceipt },
          },
        ],
      })
      .expect(200);
    expect((tamperRes.body as SyncPushResponseDto).results[0].status).toBe('rejected');
    expect(store.discrepancies.length).toBe(initialDiscCount + 1);

    // 5. Clock-drift tampered (+20 min) scan produces a clock_drift discrepancy
    const driftTs = now + 20 * 60_000;
    const driftQr = signStudentQrPayload(studentCert, studentKeys.privateKeyB64, driftTs, 'nonce-drift-1');
    const driftReceipt = signOicAttendanceReceipt(
      oicCert,
      driftQr,
      'IN',
      oicKeys.privateKeyB64,
      { oicTs: driftTs, oicMonoMs: 60_000, bootId: 'boot-oic-1' },
    );
    await request(app.getHttpServer())
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({
        ...pushBody,
        batchId: 'batch-e2e-drift',
        ops: [
          {
            opId: 'op-att-drift',
            type: 'attendance.scan',
            entityId: 'shf-today-maria',
            payload: { receipt: driftReceipt },
            createdWallTs: new Date(driftTs).toISOString(),
            createdMonoMs: 60_000,
            bootId: 'boot-oic-1',
          },
        ],
      })
      .expect(200);
    expect(store.discrepancies[0].type).toBe('clock_drift');

    // 6. Sync pull returns updated shift state
    const pullRes = await request(app.getHttpServer())
      .get('/v1/sync/pull?cursor=0')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    const pullBody = pullRes.body as SyncPullResponseDto;
    expect(pullBody.changes.length).toBeGreaterThan(0);
    expect(pullBody.nextCursor).toBeGreaterThan(0);

    // 7. Phase 5: Roster, Tasks & OIC Signoff
    const shiftsRes = await request(app.getHttpServer())
      .get('/v1/me/shifts')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(shiftsRes.body.shifts.length).toBeGreaterThan(0);

    await request(app.getHttpServer())
      .get('/v1/me/hours-summary')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);

    const createdTaskRes = await request(app.getHttpServer())
      .post('/v1/tasks')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({
        shiftId: 'shf-today-maria',
        category: 'shelving',
        assignedToUserId: stuAuth.user.id,
        title: 'Reshelve reserve returns',
      })
      .expect(201);
    const taskId = createdTaskRes.body.id as string;

    await request(app.getHttpServer())
      .patch(`/v1/tasks/${taskId}/status`)
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ status: 'done' })
      .expect(200);

    await request(app.getHttpServer())
      .post('/v1/shifts/shf-today-maria/signoff')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ remarks: 'Great work on reserve desk.' })
      .expect(200);

    // 8. Admin Web connected live to same API store (sees mobile sync batches & discrepancies)
    const adminLoginRes = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .set('X-Client-Id', 'admin')
      .send({ email: 'admin@university.edu', password: DEMO_API_PASSWORD })
      .expect(200);
    const adminAuth = adminLoginRes.body as AuthTokensResponseDto;

    // Non-admin JWT cannot access /v1/admin/*
    await request(app.getHttpServer())
      .get('/v1/admin/users')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(403);

    const batchesRes = await request(app.getHttpServer())
      .get('/v1/admin/sync-batches')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    expect(batchesRes.body.batches.length).toBeGreaterThan(0);

    const discRes = await request(app.getHttpServer())
      .get('/v1/admin/discrepancies')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    expect(discRes.body.discrepancies.length).toBeGreaterThan(0);

    const firstDiscId = discRes.body.discrepancies[0].id as string;
    const resolvedRes = await request(app.getHttpServer())
      .patch(`/v1/admin/discrepancies/${firstDiscId}/resolve`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ resolutionNotes: 'Verified with OIC duty log.' })
      .expect(200);
    expect(resolvedRes.body.status).toBe('resolved');

    const reportRes = await request(app.getHttpServer())
      .get('/v1/admin/reports/compliance')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    expect(reportRes.body.totalStudents).toBeGreaterThanOrEqual(2);
  });

  it('Phase 6: enforces request state machine, attachment validation, push dispatch & Visitor log role rules', async () => {
    const pushAdapter = app.get(FcmPushAdapter);

    const stuAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'student@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const oicAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'oic@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const adminAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'admin')
        .send({ email: 'admin@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    // 1. Attachment MIME and size validation
    await request(app.getHttpServer())
      .post('/v1/attachments')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ fileName: 'evil.exe', mimeType: 'application/x-msdownload', contentBase64: 'SGVsbG8=' })
      .expect(400);

    const oversizedBase64 = Buffer.alloc(5 * 1024 * 1024 + 10, 65).toString('base64');
    await request(app.getHttpServer())
      .post('/v1/attachments')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ fileName: 'huge.pdf', mimeType: 'application/pdf', contentBase64: oversizedBase64 })
      .expect(400);

    const attRes = await request(app.getHttpServer())
      .post('/v1/attachments')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({
        fileName: 'med-cert.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4 sample').toString('base64'),
      })
      .expect(201);
    expect(attRes.body.id).toBeTruthy();

    // 2. Self-swap rejected (400 SELF_ACTION_FORBIDDEN)
    await request(app.getHttpServer())
      .post('/v1/swap-requests')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({
        requesterShiftId: 'shf-today-maria',
        targetUserId: stuAuth.user.id,
        reason: 'Invalid self swap',
        submitNow: true,
      })
      .expect(400);

    // Verify uploaded attachment is downloadable via GET /v1/attachments/:id/download
    const dlRes = await request(app.getHttpServer())
      .get(`/v1/attachments/${attRes.body.id}/download`)
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(Buffer.from(dlRes.body).toString()).toContain('%PDF-1.4 sample');

    // 3. Leave request requires OIC endorsement & Admin approval before releasing shift
    const leaveRes = await request(app.getHttpServer())
      .post('/v1/leave-requests')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({
        shiftId: 'shf-today-maria',
        leaveType: 'sick',
        reason: 'Fever',
        attachments: [attRes.body],
        submitNow: true,
      })
      .expect(201);
    const leaveId = leaveRes.body.id as string;
    expect(leaveRes.body.status).toBe('pending_endorsement');
    expect(store.shifts.find((s) => s.id === 'shf-today-maria')?.status).not.toBe('cancelled');

    await request(app.getHttpServer())
      .patch(`/v1/requests/${leaveId}/endorse`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ requestKind: 'leave', action: 'endorse', remarks: 'Medical cert verified' })
      .expect(200);

    const leaveAdminRes = await request(app.getHttpServer())
      .patch(`/v1/requests/${leaveId}/decision`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ requestKind: 'leave', decision: 'approved', remarks: 'Leave approved' })
      .expect(200);
    expect(leaveAdminRes.body.status).toBe('approved');
    const releasedShift = store.shifts.find((s) => s.id === 'shf-today-maria');
    expect(releasedShift?.status).toBe('cancelled');

    // 4. Swap request requires partner agreement before OIC endorse -> Admin approve
    const liamAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'liam.villanueva@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const swapShiftRes = store.shifts.find((s) => s.userId === stuAuth.user.id && s.status !== 'cancelled');
    const swapShiftId = swapShiftRes?.id ?? 'shf-today-maria';
    if (swapShiftRes) swapShiftRes.status = 'scheduled';

    const partnerSwapRes = await request(app.getHttpServer())
      .post('/v1/swap-requests')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({
        requesterShiftId: swapShiftId,
        targetUserId: liamAuth.user.id,
        reason: 'Exam schedule conflict',
        submitNow: true,
      })
      .expect(201);
    const swapId = partnerSwapRes.body.id as string;
    expect(partnerSwapRes.body.status).toBe('draft');

    // OIC cannot endorse before partner student agrees
    await request(app.getHttpServer())
      .patch(`/v1/requests/${swapId}/endorse`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ requestKind: 'swap', action: 'endorse', remarks: 'Premature' })
      .expect(409);

    // Partner student agrees -> transitions to pending_endorsement
    const agreed = await request(app.getHttpServer())
      .patch(`/v1/requests/${swapId}/respond`)
      .set('Authorization', `Bearer ${liamAuth.accessToken}`)
      .send({ action: 'agree' })
      .expect(200);
    expect(agreed.body.status).toBe('pending_endorsement');

    // Admin cannot decide before OIC endorsement
    await request(app.getHttpServer())
      .patch(`/v1/requests/${swapId}/decision`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ requestKind: 'swap', decision: 'approved' })
      .expect(409);

    const endorsed = await request(app.getHttpServer())
      .patch(`/v1/requests/${swapId}/endorse`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ requestKind: 'swap', action: 'endorse', remarks: 'Verified partner agreement' })
      .expect(200);
    expect(endorsed.body.status).toBe('endorsed');

    const approved = await request(app.getHttpServer())
      .patch(`/v1/requests/${swapId}/decision`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ requestKind: 'swap', decision: 'approved', remarks: 'Approved swap' })
      .expect(200);
    expect(approved.body.status).toBe('approved');
    expect(approved.body.events.length).toBe(4);
    expect(pushAdapter.sentNotifications.some((n) => n.userId === stuAuth.user.id)).toBe(true);
    expect(store.auditLog.some((a) => a.entityId === leaveId)).toBe(true);

    const notifListRes = await request(app.getHttpServer())
      .get('/v1/notifications')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(notifListRes.body.notifications.length).toBeGreaterThanOrEqual(2);
    expect(notifListRes.body.unreadCount).toBeGreaterThanOrEqual(2);

    const firstNotifId = notifListRes.body.notifications[0].id as string;
    const markOneRes = await request(app.getHttpServer())
      .patch(`/v1/notifications/${firstNotifId}/read`)
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(markOneRes.body.updated).toBe(true);

    const markAllRes = await request(app.getHttpServer())
      .post('/v1/notifications/read-all')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(markAllRes.body.updatedCount).toBeGreaterThanOrEqual(1);

    const afterReadAll = await request(app.getHttpServer())
      .get('/v1/notifications')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(afterReadAll.body.unreadCount).toBe(0);

    // Student can cancel another draft/pending request, not an approved one
    await request(app.getHttpServer())
      .patch(`/v1/requests/${leaveId}/cancel`)
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ requestKind: 'leave', reason: 'Changed mind' })
      .expect(409);

    const swapRes = await request(app.getHttpServer())
      .post('/v1/swap-requests')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({
        requesterShiftId: 'shf-tomorrow-maria',
        targetUserId: 'usr-student-liam',
        reason: 'Schedule clash',
        submitNow: true,
      })
      .expect(201);
    await request(app.getHttpServer())
      .patch(`/v1/requests/${swapRes.body.id}/cancel`)
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ requestKind: 'swap', reason: 'Resolved locally' })
      .expect(200);

    // 4. Visitor's Log role matrix: student create/return allowed; edit/soft-delete/include_deleted forbidden (403)
    const visCreated = await request(app.getHttpServer())
      .post('/v1/visitors')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({
        sectionId: 'sec-reserve',
        visitorName: 'Juan Dela Cruz',
        affiliation: 'university_student',
        purpose: 'Reading thesis',
      })
      .expect(201);
    const visId = visCreated.body.id as string;

    await request(app.getHttpServer())
      .patch(`/v1/visitors/${visId}/checkout`)
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({})
      .expect(200);

    await request(app.getHttpServer())
      .patch(`/v1/visitors/${visId}`)
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ purpose: 'Tampered' })
      .expect(403);

    await request(app.getHttpServer())
      .delete(`/v1/visitors/${visId}`)
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ reason: 'Student cannot delete' })
      .expect(403);

    await request(app.getHttpServer())
      .get('/v1/visitors?include_deleted=true')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(403);

    // OIC soft-delete requires reason (400 if blank), succeeds when provided, and surfaces on include_deleted=true
    await request(app.getHttpServer())
      .delete(`/v1/visitors/${visId}`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ reason: '   ' })
      .expect(400);

    const deleted = await request(app.getHttpServer())
      .delete(`/v1/visitors/${visId}`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ reason: 'Logged under wrong section' })
      .expect(200);
    expect(deleted.body.deletedAt).toBeTruthy();

    const oicDeletedList = await request(app.getHttpServer())
      .get('/v1/visitors?include_deleted=true')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .expect(200);
    expect(oicDeletedList.body.visitors.some((v: { id: string }) => v.id === visId)).toBe(true);

    // 5. Offline sync push for paper_loan.borrow & paper_loan.return + summary check
    const pushRes = await request(app.getHttpServer())
      .post('/v1/sync/push')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({
        batchId: 'batch-p6-vis',
        deviceId: 'dev-stu-1',
        clientSentWallTs: new Date().toISOString(),
        clientSentMonoMs: 1000,
        bootId: 'boot-1',
        ops: [
          {
            opId: 'op-pap-1',
            type: 'paper_loan.borrow',
            entityId: 'pap-sync-1',
            payload: {
              sectionId: 'sec-reserve',
              paperCode: 'TH-999',
              paperTitle: 'Distributed Sync',
              paperType: 'thesis',
              borrowerName: 'Ana Sy',
              borrowerIdNumber: '2025-123',
            },
            createdWallTs: new Date().toISOString(),
            createdMonoMs: 1100,
            bootId: 'boot-1',
          },
          {
            opId: 'op-pap-2',
            type: 'paper_loan.return',
            entityId: 'pap-sync-1',
            payload: {},
            createdWallTs: new Date().toISOString(),
            createdMonoMs: 1200,
            bootId: 'boot-1',
          },
        ],
      })
      .expect(200);
    expect(pushRes.body.results.map((r: { status: string }) => r.status)).toEqual(['applied', 'applied']);

    const summaryRes = await request(app.getHttpServer())
      .get('/v1/visitor-log/summary')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .expect(200);
    expect(summaryRes.body.papersReturned).toBeGreaterThanOrEqual(1);
  });

  it('Phases 7–8: publishes schedule shifts to pull ledger and exports CSV/PDF compliance reports via StoragePort', async () => {
    const adminAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'admin')
        .send({ email: 'admin@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const pubRes = await request(app.getHttpServer())
      .post('/v1/admin/schedule/publish')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ semesterId: 'sem-2026-1' })
      .expect(200);
    expect(pubRes.body.generatedShiftsCount).toBeGreaterThanOrEqual(2);

    const csvRes = await request(app.getHttpServer())
      .get('/v1/admin/reports/compliance?format=csv')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    expect(csvRes.body.mimeType).toBe('text/csv');
    const csvText = Buffer.from(csvRes.body.contentBase64 as string, 'base64').toString('utf8');
    expect(csvText).toContain('section_id,section_name');
    expect(csvText).toContain('Periodicals & Serials');

    const pdfRes = await request(app.getHttpServer())
      .get('/v1/admin/reports/compliance?format=pdf')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    expect(pdfRes.body.mimeType).toBe('application/pdf');
    const pdfText = Buffer.from(pdfRes.body.contentBase64 as string, 'base64').toString('utf8');
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('%%EOF');

    const dlRes = await request(app.getHttpServer())
      .get(`/v1/admin/reports/exports/${pdfRes.body.storageId}/download`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    expect(dlRes.body.storageId).toBe(pdfRes.body.storageId);

    const dbHealthRes = await request(app.getHttpServer())
      .get('/v1/admin/database/health')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    expect(['postgres', 'in-memory']).toContain(dbHealthRes.body.mode);
    expect(['primary', 'backup']).toContain(dbHealthRes.body.activeDb);
    expect(typeof dbHealthRes.body.autoFailover).toBe('boolean');

    const simDownRes = await request(app.getHttpServer())
      .post('/v1/admin/database/simulate-primary')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ disabled: true })
      .expect(200);
    expect(simDownRes.body.primarySimulatedDown).toBe(true);
    await request(app.getHttpServer())
      .post('/v1/admin/database/simulate-primary')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ disabled: false })
      .expect(200);

    // Admin creates OIC account with autogenerated password, edits it, and imports JSON/CSV batch
    const createdOic = await request(app.getHttpServer())
      .post('/v1/admin/users')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({
        universityId: '2026-88001',
        email: 'new.oic@university.edu',
        fullName: 'New OIC User',
        role: 'oic',
        department: 'BS Information Technology',
        sectionIds: ['sec-periodicals'],
      })
      .expect(201);
    expect(createdOic.body.generatedPassword).toBeTruthy();

    await request(app.getHttpServer())
      .post('/v1/auth/login')
      .set('X-Client-Id', 'mobile')
      .send({ email: 'new.oic@university.edu', password: createdOic.body.generatedPassword })
      .expect(200);

    const updatedOic = await request(app.getHttpServer())
      .patch(`/v1/admin/users/${createdOic.body.id}`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ role: 'student', universityId: '2026-88002', resetPassword: true })
      .expect(200);
    expect(updatedOic.body.role).toBe('student');
    expect(updatedOic.body.universityId).toBe('2026-88002');
    expect(updatedOic.body.generatedPassword).toBeTruthy();

    const imported = await request(app.getHttpServer())
      .post('/v1/admin/users/import')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({
        rows: [
          {
            rowNumber: 1,
            universityId: '2026-88003',
            email: 'batch.stu@university.edu',
            fullName: 'Batch Student',
            role: 'student',
            department: 'BS Civil Engineering',
            errors: [],
          },
        ],
      })
      .expect(200);
    expect(imported.body.importedCount).toBe(1);
    expect(imported.body.credentials).toHaveLength(1);
    expect(imported.body.credentials[0].generatedPassword).toBeTruthy();

    // Phase 2 OLAP Analytics endpoints: 200 for Admin, 403 for Student & OIC
    const stuTokens = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'student@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;
    const oicTokens = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'oic@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const analyticsPaths = [
      '/v1/admin/analytics/freshness',
      '/v1/admin/analytics/compliance',
      '/v1/admin/analytics/sections?grain=week',
      '/v1/admin/analytics/requests-funnel',
      '/v1/admin/analytics/visitor-traffic',
      '/v1/admin/analytics/attendance-integrity',
    ];
    for (const path of analyticsPaths) {
      await request(app.getHttpServer())
        .get(path)
        .set('Authorization', `Bearer ${adminAuth.accessToken}`)
        .expect(200);
      await request(app.getHttpServer())
        .get(path)
        .set('Authorization', `Bearer ${stuTokens.accessToken}`)
        .expect(403);
      await request(app.getHttpServer())
        .get(path)
        .set('Authorization', `Bearer ${oicTokens.accessToken}`)
        .expect(403);
    }
  });

  it('Available Shift Dates: Figma rules enforce 9am-5pm, 6 slots/day, 20h cap, FCFS confirm & 2-day cancel', async () => {
    const adminAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'admin')
        .send({ email: 'admin@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;
    const stuAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'liam.villanueva@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    // Remove synthetic shifts added to Liam by prior tests so 10-hour (600 min) capacity calculation is isolated
    for (let i = store.shifts.length - 1; i >= 0; i -= 1) {
      if (store.shifts[i].userId === stuAuth.user.id && store.shifts[i].id !== 'shf-today-liam') {
        store.shifts.splice(i, 1);
      }
    }

    // Student cannot open an available date
    await request(app.getHttpServer())
      .post('/v1/available-dates')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ shiftDate: '2026-12-15' })
      .expect(403);

    // Sunday is rejected (400)
    await request(app.getHttpServer())
      .post('/v1/available-dates')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ shiftDate: '2026-12-13' })
      .expect(400);

    // Pick a non-Sunday date >= 5 days from now
    let futureWeekday = '2026-12-16';
    for (let offset = 5; offset <= 10; offset += 1) {
      const candidate = new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      if (new Date(`${candidate}T00:00:00Z`).getUTCDay() !== 0) {
        futureWeekday = candidate;
        break;
      }
    }

    // Admin opens a date -> fixed 9:00 AM - 5:00 PM (09:00-17:00) and 6 slots/day
    const openRes = await request(app.getHttpServer())
      .post('/v1/available-dates')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ shiftDate: futureWeekday })
      .expect(201);
    const availId = openRes.body.date.id as string;
    expect(openRes.body.date.status).toBe('open');
    expect(openRes.body.date.startTime).toBe('08:00');
    expect(openRes.body.date.endTime).toBe('17:00');
    expect(openRes.body.date.slotsTotal).toBe(6);

    // Booking > 2 days away requires OIC approval first (pending, createdShift: null)
    const appRes = await request(app.getHttpServer())
      .post('/v1/shift-applications')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ availableDateId: availId, notes: 'Ready for duty' })
      .expect(201);
    const appId = appRes.body.application.id as string;
    expect(appRes.body.application.status).toBe('pending');
    expect(appRes.body.createdShift).toBeNull();

    await request(app.getHttpServer())
      .post('/v1/shift-applications')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ availableDateId: availId })
      .expect(409);

    const oicAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'oic@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    // OIC approves the >2-day shift request -> creates scheduled 10-hour (600 min) shift
    const decideRes = await request(app.getHttpServer())
      .post(`/v1/shift-applications/${appId}/decide`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ action: 'approve' })
      .expect(200);
    const createdShiftId = decideRes.body.createdShift.id as string;
    expect(decideRes.body.application.status).toBe('approved');
    expect(decideRes.body.createdShift.shiftDate).toBe(futureWeekday);
    expect(decideRes.body.createdShift.durationMinutes).toBe(600);

    // OIC cannot sign off a future shift (today only)
    await request(app.getHttpServer())
      .post(`/v1/shifts/${createdShiftId}/signoff`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ remarks: 'Early signoff attempt' })
      .expect(409);

    // Student sees confirmed shift in /v1/me/shifts
    const myShiftsRes = await request(app.getHttpServer())
      .get('/v1/me/shifts')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(myShiftsRes.body.shifts.some((s: { id: string }) => s.id === createdShiftId)).toBe(true);

    // Cancelling >= 2 days before duty succeeds and frees the shift slot
    const cancelRes = await request(app.getHttpServer())
      .post(`/v1/shift-applications/${appId}/cancel`)
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(cancelRes.body.application.status).toBe('cancelled');
    const releasedShift = store.shifts.find((s) => s.id === createdShiftId);
    expect(releasedShift?.status).toBe('cancelled');

    // Re-request, approve, delete open date as Admin, verify scheduled shift is removed, then reopen & re-book
    const rebookRes = await request(app.getHttpServer())
      .post('/v1/shift-applications')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ availableDateId: availId })
      .expect(201);
    const rebookDecide = await request(app.getHttpServer())
      .post(`/v1/shift-applications/${rebookRes.body.application.id}/decide`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ action: 'approve' })
      .expect(200);
    const shiftToDropId = rebookDecide.body.createdShift.id as string;

    await request(app.getHttpServer())
      .delete(`/v1/available-dates/${availId}`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    expect(store.shifts.find((s) => s.id === shiftToDropId)).toBeUndefined();

    const reopenRes = await request(app.getHttpServer())
      .post('/v1/available-dates')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ shiftDate: futureWeekday })
      .expect(201);
    const reopenedId = reopenRes.body.date.id as string;
    const finalBookReq = await request(app.getHttpServer())
      .post('/v1/shift-applications')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ availableDateId: reopenedId })
      .expect(201);
    const finalBook = await request(app.getHttpServer())
      .post(`/v1/shift-applications/${finalBookReq.body.application.id}/decide`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ action: 'approve' })
      .expect(200);

    // OIC cannot delete a scheduled date (403) but can edit end time (08:00-17:00) cascading to the shift
    await request(app.getHttpServer())
      .delete(`/v1/available-dates/${reopenedId}`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .expect(403);

    const oicPatchRes = await request(app.getHttpServer())
      .patch(`/v1/available-dates/${reopenedId}`)
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ endTime: '16:00' })
      .expect(200);
    expect(oicPatchRes.body.date.endTime).toBe('16:00');
    expect(store.shifts.find((s) => s.id === finalBook.body.createdShift.id)?.durationMinutes).toBe(480);

    // Admin can set a custom password for a user
    await request(app.getHttpServer())
      .patch(`/v1/admin/users/${oicAuth.user.id}`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ newPassword: 'password123' })
      .expect(200);
  });

  it('Admin can edit a student renderedMinutes and reflect across users, summary, and compliance report', async () => {
    const adminAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'admin')
        .send({ email: 'admin@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const stuAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'student@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const patchRes = await request(app.getHttpServer())
      .patch(`/v1/admin/users/${stuAuth.user.id}`)
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ renderedMinutes: 750 })
      .expect(200);
    expect(patchRes.body.renderedMinutes).toBe(750);

    const usersRes = await request(app.getHttpServer())
      .get('/v1/admin/users')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    const updatedUser = usersRes.body.users.find((u: { id: string }) => u.id === stuAuth.user.id);
    expect(updatedUser.renderedMinutes).toBe(750);

    const summaryRes = await request(app.getHttpServer())
      .get('/v1/me/hours-summary')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(summaryRes.body.renderedMinutes).toBe(750);

    const reportRes = await request(app.getHttpServer())
      .get('/v1/admin/reports/compliance')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .expect(200);
    expect(reportRes.body.totalRenderedHours).toBeGreaterThanOrEqual(12.5);
  });

  it('Enforces past-date rejection, in_progress swap/leave lock, and numeric-hyphen ID validation', async () => {
    const adminAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'admin')
        .send({ email: 'admin@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const stuAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'student@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const liamAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'liam.villanueva@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    await request(app.getHttpServer())
      .post('/v1/available-dates')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ shiftDate: '2020-01-08' })
      .expect(400);

    await request(app.getHttpServer())
      .post('/v1/admin/users')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({
        universityId: 'ABC-123!',
        email: 'badid@university.edu',
        fullName: 'Bad Id User',
        role: 'student',
        department: 'BS Information Technology',
      })
      .expect(400);

    await request(app.getHttpServer())
      .post('/v1/admin/users')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({
        universityId: '2026-88999',
        email: 'baddept@university.edu',
        fullName: 'Bad Dept User',
        role: 'student',
        department: 'BA Fine Arts',
      })
      .expect(400);

    const activeShift = store.shifts.find((s) => s.userId === stuAuth.user.id);
    if (activeShift) {
      const prevStatus = activeShift.status;
      activeShift.status = 'in_progress';

      await request(app.getHttpServer())
        .post('/v1/swap-requests')
        .set('Authorization', `Bearer ${stuAuth.accessToken}`)
        .send({
          requesterShiftId: activeShift.id,
          targetUserId: liamAuth.user.id,
          reason: 'Should fail while on duty',
          submitNow: true,
        })
        .expect(409);

      await request(app.getHttpServer())
        .post('/v1/leave-requests')
        .set('Authorization', `Bearer ${stuAuth.accessToken}`)
        .send({
          shiftId: activeShift.id,
          leaveType: 'sick',
          reason: 'Should fail while on duty',
          submitNow: true,
        })
        .expect(409);

      activeShift.status = prevStatus;
    }

    // Multi-shift Time-Out prioritizes the in_progress shift even when a scheduled future shift exists first
    const multiInProgress = store.shifts.find((s) => s.userId === stuAuth.user.id);
    if (multiInProgress) {
      multiInProgress.status = 'in_progress';
      const futureScheduled = {
        ...multiInProgress,
        id: 'shf-future-scheduled-e2e',
        shiftDate: '2026-12-22',
        status: 'scheduled' as const,
      };
      store.shifts.unshift(futureScheduled);

      const multiKeys = generateEd25519Keypair();
      const stuKeys2 = generateEd25519Keypair();
      const sCert = (
        await request(app.getHttpServer())
          .post('/v1/student/pass-certificates')
          .set('Authorization', `Bearer ${stuAuth.accessToken}`)
          .send({ deviceId: 'stu-dev-multi', studentDevicePubkey: stuKeys2.publicKeyB64 })
          .expect(201)
      ).body as StudentPassCertificateDto;
      const oicAuth2 = (
        await request(app.getHttpServer())
          .post('/v1/auth/login')
          .set('X-Client-Id', 'mobile')
          .send({ email: 'oic@university.edu', password: DEMO_API_PASSWORD })
          .expect(200)
      ).body as AuthTokensResponseDto;
      const oCert = (
        await request(app.getHttpServer())
          .post('/v1/oic/duty-certificates')
          .set('Authorization', `Bearer ${oicAuth2.accessToken}`)
          .send({
            shiftId: futureScheduled.id,
            sectionId: futureScheduled.sectionId,
            deviceId: 'oic-dev-multi',
            oicDevicePubkey: multiKeys.publicKeyB64,
          })
          .expect(201)
      ).body as DutyCertificateDto;

      const tNow = Date.now();
      const sQr = signStudentQrPayload(sCert, stuKeys2.privateKeyB64, tNow, 'nonce-multi-out');
      const rReceipt = signOicAttendanceReceipt(oCert, sQr, 'OUT', multiKeys.privateKeyB64, {
        oicTs: tNow,
        oicMonoMs: 90_000,
        bootId: 'boot-multi',
      });
      const outRes = await request(app.getHttpServer())
        .post('/v1/sync/push')
        .set('Authorization', `Bearer ${oicAuth2.accessToken}`)
        .send({
          batchId: 'batch-multi-out',
          deviceId: 'oic-dev-multi',
          clientSentWallTs: new Date(tNow).toISOString(),
          clientSentMonoMs: 90_100,
          bootId: 'boot-multi',
          ops: [
            {
              opId: 'op-multi-out',
              type: 'attendance.scan',
              entityId: multiInProgress.id,
              payload: { receipt: rReceipt },
              createdWallTs: new Date(tNow).toISOString(),
              createdMonoMs: 90_000,
              bootId: 'boot-multi',
            },
          ],
        })
        .expect(200);
      expect((outRes.body as SyncPushResponseDto).results[0].status).toBe('applied');
      expect(multiInProgress.status).toBe('completed');
      expect(futureScheduled.status).toBe('scheduled');
      store.shifts.shift();
    }
  });

  it('Messages: persists messages in store, hides student peers from contacts, and enforces permissions', async () => {
    const stuAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'student@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;
    const oicAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'mobile')
        .send({ email: 'oic@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const adminAuth = (
      await request(app.getHttpServer())
        .post('/v1/auth/login')
        .set('X-Client-Id', 'admin')
        .send({ email: 'admin@university.edu', password: DEMO_API_PASSWORD })
        .expect(200)
    ).body as AuthTokensResponseDto;

    const stuList = await request(app.getHttpServer())
      .get('/v1/messages')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    const contacts = stuList.body.contacts as Array<{ id: string; role: string }>;
    expect(contacts.some((c) => c.role === 'oic')).toBe(true);
    expect(contacts.some((c) => c.role === 'student')).toBe(true);
    expect(contacts.some((c) => c.role === 'admin')).toBe(false);

    // Student cannot message admin
    await request(app.getHttpServer())
      .post('/v1/messages')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ to: 'usr-admin-elena', text: 'Hi Admin' })
      .expect(403);

    // Student CAN message another student and an OIC
    await request(app.getHttpServer())
      .post('/v1/messages')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ to: 'usr-student-liam', text: 'Hi Liam, swap check?' })
      .expect(201);

    // Student sends a message to OIC -> OIC sees it
    const sendRes = await request(app.getHttpServer())
      .post('/v1/messages')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .send({ to: 'usr-oic-carlo', text: 'Good morning OIC Carlo, arriving on time.' })
      .expect(201);
    expect(sendRes.body.message.to).toBe('usr-oic-carlo');

    // OIC -> Admin and Admin -> Student are allowed
    await request(app.getHttpServer())
      .post('/v1/messages')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .send({ to: 'usr-admin-elena', text: 'Shift roster updated.' })
      .expect(201);
    await request(app.getHttpServer())
      .post('/v1/messages')
      .set('Authorization', `Bearer ${adminAuth.accessToken}`)
      .send({ to: 'usr-student-maria', text: 'Schedule approved.' })
      .expect(201);

    // Swap partner search: students require exact full name; OIC/admin can search partially
    const partialStu = await request(app.getHttpServer())
      .get('/v1/requests/swap-partners?q=Liam')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(partialStu.body.partners).toHaveLength(0);

    const exactStu = await request(app.getHttpServer())
      .get('/v1/requests/swap-partners?q=Liam%20Villanueva')
      .set('Authorization', `Bearer ${stuAuth.accessToken}`)
      .expect(200);
    expect(exactStu.body.partners.some((p: { id: string }) => p.id === 'usr-student-liam')).toBe(true);

    const oicList = await request(app.getHttpServer())
      .get('/v1/messages')
      .set('Authorization', `Bearer ${oicAuth.accessToken}`)
      .expect(200);
    const msgs = oicList.body.messages as Array<{ id: string; from: string; text: string }>;
    expect(msgs.some((m) => m.id === sendRes.body.message.id && m.from === 'usr-student-maria')).toBe(true);
  });
});
