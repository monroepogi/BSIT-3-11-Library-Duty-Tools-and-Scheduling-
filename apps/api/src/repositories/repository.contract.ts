import type {
  CreateUserDto,
  ShiftDto,
  SyncPullChangeDto,
  TaskDto,
  UserProfileDto,
  VisitorLogDto,
} from '@vits/shared-types';
import { hashPasswordArgon2id } from '../common/password.util';
import { DEMO_API_PASSWORD, InMemoryApiStore } from './in-memory.store';

export interface VitsRepositoryPort {
  upsertUser(dto: CreateUserDto & { id: string }): Promise<UserProfileDto>;
  findUserByEmail(email: string): Promise<UserProfileDto | null>;
  listUsers(): Promise<UserProfileDto[]>;

  saveShift(shift: ShiftDto): Promise<ShiftDto>;
  listShiftsForUser(userId: string): Promise<ShiftDto[]>;

  saveTask(task: TaskDto): Promise<TaskDto>;
  listTasks(shiftId?: string): Promise<TaskDto[]>;

  saveVisitor(visitor: VisitorLogDto): Promise<VisitorLogDto>;
  listVisitors(includeDeleted: boolean): Promise<VisitorLogDto[]>;
  softDeleteVisitor(
    id: string,
    actorUserId: string,
    actorName: string,
    reason: string,
  ): Promise<VisitorLogDto | null>;

  appendChange(entry: Omit<SyncPullChangeDto, 'changeSeq'> & {
    targetUserIds: string[] | null;
    targetSectionIds: string[] | null;
  }): Promise<number>;
  pullChanges(user: UserProfileDto, cursor: number, limit: number): Promise<{
    changes: SyncPullChangeDto[];
    nextCursor: number;
    hasMore: boolean;
  }>;
}

export class InMemoryRepositoryAdapter implements VitsRepositoryPort {
  constructor(private readonly store: InMemoryApiStore) {}

  async upsertUser(dto: CreateUserDto & { id: string }): Promise<UserProfileDto> {
    const email = dto.email.trim().toLowerCase();
    const existing = this.store.findUserByEmail(email) ?? this.store.findUserById(dto.id);
    const sectionIds = dto.sectionIds ?? [];
    const profile: UserProfileDto = {
      id: existing?.profile.id ?? dto.id,
      universityId: dto.universityId,
      email,
      fullName: dto.fullName,
      role: dto.role,
      department: dto.department,
      active: existing?.profile.active ?? true,
      sectionIds,
      sectionNames: sectionIds.map((s) => this.store.getSectionName(s)),
    };
    if (existing) {
      existing.profile = profile;
    } else {
      this.store.users.push({
        profile,
        passwordHash: hashPasswordArgon2id(DEMO_API_PASSWORD),
      });
    }
    return profile;
  }

  async findUserByEmail(email: string): Promise<UserProfileDto | null> {
    return this.store.findUserByEmail(email)?.profile ?? null;
  }

  async listUsers(): Promise<UserProfileDto[]> {
    return this.store.users.map((u) => u.profile);
  }

  async saveShift(shift: ShiftDto): Promise<ShiftDto> {
    const idx = this.store.shifts.findIndex((s) => s.id === shift.id);
    if (idx >= 0) this.store.shifts[idx] = shift;
    else this.store.shifts.push(shift);
    return shift;
  }

  async listShiftsForUser(userId: string): Promise<ShiftDto[]> {
    return this.store.shifts.filter((s) => s.userId === userId);
  }

  async saveTask(task: TaskDto): Promise<TaskDto> {
    const idx = this.store.tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) this.store.tasks[idx] = task;
    else this.store.tasks.unshift(task);
    return task;
  }

  async listTasks(shiftId?: string): Promise<TaskDto[]> {
    return shiftId ? this.store.tasks.filter((t) => t.shiftId === shiftId) : [...this.store.tasks];
  }

  async saveVisitor(visitor: VisitorLogDto): Promise<VisitorLogDto> {
    const idx = this.store.visitors.findIndex((v) => v.id === visitor.id);
    if (idx >= 0) this.store.visitors[idx] = visitor;
    else this.store.visitors.unshift(visitor);
    return visitor;
  }

  async listVisitors(includeDeleted: boolean): Promise<VisitorLogDto[]> {
    return this.store.visitors.filter((v) => includeDeleted || v.deletedAt === null);
  }

  async softDeleteVisitor(
    id: string,
    actorUserId: string,
    actorName: string,
    reason: string,
  ): Promise<VisitorLogDto | null> {
    const rec = this.store.visitors.find((v) => v.id === id);
    if (!rec) return null;
    rec.deletedAt = new Date().toISOString();
    rec.deletedByUserId = actorUserId;
    rec.deletedByName = actorName;
    rec.deleteReason = reason;
    rec.version += 1;
    return rec;
  }

  async appendChange(
    entry: Omit<SyncPullChangeDto, 'changeSeq'> & {
      targetUserIds: string[] | null;
      targetSectionIds: string[] | null;
    },
  ): Promise<number> {
    return this.store.recordChange(
      entry.table,
      entry.id,
      entry.op,
      entry.data,
      entry.version,
      entry.targetUserIds,
      entry.targetSectionIds,
    );
  }

  async pullChanges(user: UserProfileDto, cursor: number, limit: number) {
    return this.store.pullChangesForUser(user, cursor, limit);
  }
}
