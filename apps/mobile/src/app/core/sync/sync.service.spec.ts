import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { describe, expect, it } from 'vitest';
import { AUTH_SESSION_PORT, MockChaosService, provideVitsNetwork } from '@vits/shared-network';
import { getLibraryDateString, type ShiftDto, type TaskDto, type UserProfileDto } from '@vits/shared-types';
import { environment } from '../../../environments/environment';
import { HomePage } from '../../pages/shared/home/home.page';
import { RequestsPage } from '../../pages/shared/requests/requests.page';
import { TasksPage } from '../../pages/shared/tasks/tasks.page';
import { VisitorsPage } from '../../pages/shared/visitors/visitors.page';
import { AuthService } from '../auth.service';
import {
  LOCAL_DB_DRIVER,
  LocalDbService,
  type LocalDbSnapshot,
  type LocalDbStorageDriver,
} from '../db/local-db.service';
import {
  OutboxRepository,
  RequestsRepository,
  ShiftsRepository,
  TasksRepository,
  VisitorsRepository,
} from '../db/repositories';
import { VAULT_STORAGE_ADAPTER, type VaultStorageAdapter } from '../secure-vault.service';
import { SyncService } from './sync.service';

function createPersistentDrivers() {
  let dbSnap: string | null = null;
  const kv = new Map<string, string>();
  const dbDriver: LocalDbStorageDriver = {
    async readSnapshot(): Promise<LocalDbSnapshot | null> {
      return dbSnap ? (JSON.parse(dbSnap) as LocalDbSnapshot) : null;
    },
    async writeSnapshot(snapshot: LocalDbSnapshot): Promise<void> {
      dbSnap = JSON.stringify(snapshot);
    },
    async clearSnapshot(): Promise<void> {
      dbSnap = null;
    },
  };
  const vaultDriver: VaultStorageAdapter = {
    async get(k) {
      return kv.get(k) ?? null;
    },
    async set(k, v) {
      kv.set(k, v);
    },
    async remove(k) {
      kv.delete(k);
    },
  };
  return { dbDriver, vaultDriver };
}

function setupApp(drivers: ReturnType<typeof createPersistentDrivers>) {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      provideVitsNetwork(environment),
      { provide: AUTH_SESSION_PORT, useExisting: AuthService },
      { provide: LOCAL_DB_DRIVER, useValue: drivers.dbDriver },
      { provide: VAULT_STORAGE_ADAPTER, useValue: drivers.vaultDriver },
    ],
  });
}

describe('Mobile Offline Persistence, Transaction Rollback & Cache-First UI (Phases 4–5)', () => {
  it('persists offline outbox writes & PIN across simulated app restart and supports offline unlock', async () => {
    const drivers = createPersistentDrivers();
    setupApp(drivers);

    const auth1 = TestBed.inject(AuthService);
    const tasksRepo1 = TestBed.inject(TasksRepository);
    const outbox1 = TestBed.inject(OutboxRepository);

    const today = getLibraryDateString(new Date(), 'Asia/Manila');
    const student: UserProfileDto = {
      id: 'usr-student-maria',
      universityId: '2024-10482',
      email: 'student@university.edu',
      fullName: 'Maria Santos',
      role: 'student',
      department: 'LIS',
      active: true,
      sectionIds: ['sec-reserve'],
      sectionNames: ['Reserve & Thesis Section'],
    };

    auth1.updateTokens({
      accessToken: 'acc-live',
      refreshToken: 'ref-live',
      expiresInSec: 900,
      user: student,
    });
    await auth1.setupOfflinePin('2580');

    const seededTask: TaskDto = {
      id: 'tsk-offline-1',
      shiftId: `shf-${today}`,
      sectionId: 'sec-reserve',
      sectionName: 'Reserve & Thesis Section',
      category: 'shelving',
      assignedToUserId: student.id,
      assignedToName: student.fullName,
      createdByUserId: 'usr-oic-carlo',
      createdByName: 'Carlo Reyes',
      title: 'Shelve encyclopedias offline',
      description: null,
      status: 'todo',
      completedAt: null,
      version: 1,
    };
    await tasksRepo1.replaceTasks([seededTask]);
    await tasksRepo1.updateLocalTaskStatus(seededTask.id, 'done');
    await outbox1.enqueue({
      entityType: 'task',
      entityId: seededTask.id,
      type: 'task.update_status',
      label: 'Task done offline',
      payload: { status: 'done' },
    });

    // Simulate full app restart by resetting TestBed while keeping persistent storage
    setupApp(drivers);
    const auth2 = TestBed.inject(AuthService);
    const tasksRepo2 = TestBed.inject(TasksRepository);
    const outbox2 = TestBed.inject(OutboxRepository);

    await auth2.ensureInitialized();
    expect(auth2.locked()).toBe(false);
    auth2.lockSession();
    expect(auth2.locked()).toBe(true);
    expect(await auth2.unlockWithPin('0000')).toBe(false);
    expect(await auth2.unlockWithPin('2580')).toBe(true);
    expect(auth2.locked()).toBe(false);
    expect(outbox2.pendingCount()).toBe(1);
    expect(tasksRepo2.tasks()[0].status).toBe('done');
    expect(tasksRepo2.tasks()[0].pendingSync).toBe(true);
  });

  it('does not advance sync cursor when pull transaction fails mid-flight', async () => {
    const drivers = createPersistentDrivers();
    setupApp(drivers);
    const db = TestBed.inject(LocalDbService);
    await db.init();

    await expect(
      db.runTransaction((draft) => {
        draft.syncState.cursor = 42;
        throw new Error('Simulated mid-pull SQLite crash');
      }),
    ).rejects.toThrow('Simulated mid-pull SQLite crash');

    expect(db.state().syncState.cursor).toBe(0);
    await db.reloadFromDisk();
    expect(db.state().syncState.cursor).toBe(0);
  });

  it('renders HomePage and TasksPage immediately from local cache while completely offline', async () => {
    const drivers = createPersistentDrivers();
    setupApp(drivers);

    const auth = TestBed.inject(AuthService);
    const chaos = TestBed.inject(MockChaosService);
    const shiftsRepo = TestBed.inject(ShiftsRepository);
    const visitorsRepo = TestBed.inject(VisitorsRepository);

    chaos.forcedOffline.set(true);
    const today = getLibraryDateString(new Date(), 'Asia/Manila');
    const student: UserProfileDto = {
      id: 'usr-student-maria',
      universityId: '2024-10482',
      email: 'student@university.edu',
      fullName: 'Maria Santos',
      role: 'student',
      department: 'LIS',
      active: true,
      sectionIds: ['sec-reserve'],
      sectionNames: ['Reserve & Thesis Section'],
    };
    auth.updateTokens({
      accessToken: 'acc-1',
      refreshToken: 'ref-1',
      expiresInSec: 900,
      user: student,
    });

    const shift: ShiftDto = {
      id: 'shf-cached-today',
      semesterId: 'sem-2026-1',
      sectionId: 'sec-reserve',
      sectionCode: 'RES-3F',
      sectionName: 'Reserve & Thesis Section',
      location: '3F North Reading Room',
      userId: student.id,
      userFullName: student.fullName,
      oicName: 'Carlo Reyes',
      shiftDate: today,
      startsAt: `${today}T08:00:00+08:00`,
      endsAt: `${today}T12:00:00+08:00`,
      durationMinutes: 240,
      roleInShift: 'student',
      status: 'in_progress',
      attendance: { checkInAt: `${today}T08:00:00+08:00`, checkOutAt: null, verificationStatus: 'verified' },
      signedOffBy: null,
      signedOffAt: null,
      signoffRemarks: null,
      version: 1,
    };
    await shiftsRepo.replaceShifts([shift]);
    await shiftsRepo.setHoursSummary({
      semesterId: 'sem-2026-1',
      semesterName: '1st Sem',
      renderedMinutes: 1440,
      weeklyRenderedMinutes: 240,
      approvedLeaveMinutes: 0,
      pendingMinutes: 0,
      semesterCapMinutes: 3600,
      weeklyCapMinutes: 600,
    });
    await visitorsRepo.replaceAll(
      [
        {
          id: 'vis-cached-1',
          sectionId: 'sec-reserve',
          sectionName: 'Main Library',
          recordedByUserId: student.id,
          recordedByName: student.fullName,
          visitorName: 'Alyssa Cruz',
          visitorIdNumber: '2024-9901',
          affiliation: 'university_student',
          collegeOrOrg: null,
          purpose: 'Thesis research',
          logDate: today,
          checkedInAt: `${today}T09:15:00+08:00`,
          checkedOutAt: null,
          notes: null,
          deletedAt: null,
          deletedByUserId: null,
          deletedByName: null,
          deleteReason: null,
          version: 1,
        },
      ],
      [],
      [],
    );

    const homeFixture = TestBed.createComponent(HomePage);
    homeFixture.detectChanges();
    expect(homeFixture.nativeElement.textContent).toContain('Maria Santos');
    expect(homeFixture.nativeElement.textContent).toContain('You are ON DUTY');
    expect(homeFixture.nativeElement.textContent).toContain('Offline mode');

    const tasksFixture = TestBed.createComponent(TasksPage);
    tasksFixture.detectChanges();
    expect(tasksFixture.nativeElement.textContent).toContain('Alyssa Cruz');

    // SyncService stays idle safely when offline
    const sync = TestBed.inject(SyncService);
    await sync.syncNow();
    expect(sync.syncing()).toBe(false);
  });

  it('renders RequestsPage & VisitorsPage from local cache and queues Phase 6 ops offline', async () => {
    const drivers = createPersistentDrivers();
    setupApp(drivers);

    const auth = TestBed.inject(AuthService);
    const chaos = TestBed.inject(MockChaosService);
    const requestsRepo = TestBed.inject(RequestsRepository);
    const visitorsRepo = TestBed.inject(VisitorsRepository);
    const outbox = TestBed.inject(OutboxRepository);

    chaos.forcedOffline.set(true);
    const oic: UserProfileDto = {
      id: 'usr-oic-carlo',
      universityId: '2023-08119',
      email: 'oic@university.edu',
      fullName: 'Carlo Reyes',
      role: 'oic',
      department: 'BS CS',
      active: true,
      sectionIds: ['sec-periodicals'],
      sectionNames: ['Periodicals & Serials'],
    };
    auth.updateTokens({
      accessToken: 'acc-oic',
      refreshToken: 'ref-oic',
      expiresInSec: 900,
      user: oic,
    });

    await requestsRepo.replaceRequests(
      [
        {
          id: 'swp-offline-1',
          kind: 'swap',
          semesterId: 'sem-2026-1',
          sectionId: 'sec-periodicals',
          sectionName: 'Periodicals & Serials',
          requesterUserId: 'usr-student-maria',
          requesterName: 'Maria Santos',
          requesterShiftId: 'shf-today-maria',
          requesterShiftLabel: 'Today 08:00',
          targetUserId: 'usr-student-liam',
          targetUserName: 'Liam Villanueva',
          targetShiftId: null,
          targetShiftLabel: null,
          reason: 'Exam schedule',
          status: 'pending_endorsement',
          endorsedBy: null,
          endorsedAt: null,
          decidedBy: null,
          decidedAt: null,
          decisionRemarks: null,
          createdAt: new Date().toISOString(),
          events: [],
          version: 1,
        },
      ],
      [],
    );

    const today = getLibraryDateString(new Date(), 'Asia/Manila');
    await visitorsRepo.replaceAll(
      [
        {
          id: 'vis-offline-1',
          sectionId: 'sec-periodicals',
          sectionName: 'Periodicals & Serials',
          recordedByUserId: oic.id,
          recordedByName: oic.fullName,
          visitorName: 'Patricio Gomez',
          visitorIdNumber: '2025-8812',
          affiliation: 'university_student',
          collegeOrOrg: 'CS',
          purpose: 'Research',
          logDate: today,
          checkedInAt: new Date().toISOString(),
          checkedOutAt: null,
          notes: null,
          deletedAt: null,
          deletedByUserId: null,
          deletedByName: null,
          deleteReason: null,
          version: 1,
        },
      ],
      [],
      [],
    );

    const reqFixture = TestBed.createComponent(RequestsPage);
    reqFixture.detectChanges();
    expect(reqFixture.nativeElement.textContent).toContain('Exam schedule');

    await reqFixture.componentInstance.endorse(reqFixture.componentInstance.requests()[0]);
    expect(requestsRepo.swapRequests()[0].status).toBe('endorsed');

    const visFixture = TestBed.createComponent(VisitorsPage);
    visFixture.detectChanges();
    expect(visFixture.nativeElement.textContent).toContain('Patricio Gomez');
    expect(outbox.pendingCount()).toBe(1);
  });
});
