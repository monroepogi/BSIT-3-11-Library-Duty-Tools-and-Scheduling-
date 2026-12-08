import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  IonButton,
  IonContent,
  IonHeader,
  IonIcon,
  IonRefresher,
  IonRefresherContent,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular';
import { firstValueFrom } from 'rxjs';
import { ApiClient } from '@vits/shared-network';
import {
  getLibraryDateString,
  type AvailableShiftDateDto,
  type CreateAvailableShiftDateDto,
  type CreateShiftApplicationDto,
  type DecideShiftApplicationDto,
  type ShiftApplicationDto,
  type ShiftDto,
  type UpdateAvailableShiftDateDto,
} from '@vits/shared-types';
import { AuthService } from '../../../core/auth.service';
import { ShiftsRepository } from '../../../core/db/repositories';
import { SyncService } from '../../../core/sync/sync.service';

interface CalendarCell {
  empty: boolean;
  dateStr: string;
  dayNum: number;
  isSunday: boolean;
  isPast: boolean;
  dayClass: string;
  confirmed: boolean;
}

function isSundayIsoDate(dateStr: string): boolean {
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay() === 0;
}

function nextNonSundayIsoDate(): string {
  for (let offset = 1; offset <= 7; offset += 1) {
    const candidate = getLibraryDateString(new Date(Date.now() + offset * 86_400_000), 'Asia/Manila');
    if (!isSundayIsoDate(candidate)) return candidate;
  }
  return getLibraryDateString(new Date(Date.now() + 86_400_000), 'Asia/Manila');
}

function buildMonthCells(
  year: number,
  month: number,
  availMap: Map<string, AvailableShiftDateDto>,
  shiftDates: Set<string>,
  todayIso: string,
): CalendarCell[] {
  const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const mondayLead = (firstDow + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cells: CalendarCell[] = [];
  for (let i = 0; i < mondayLead; i++) {
    cells.push({ empty: true, dateStr: `pad-${i}`, dayNum: 0, isSunday: false, isPast: false, dayClass: '', confirmed: false });
  }
  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const isSunday = isSundayIsoDate(dateStr);
    const isPast = dateStr < todayIso;
    const avail = availMap.get(dateStr);
    const hasShift = shiftDates.has(dateStr);
    const dayClass = avail
      ? avail.slotsTaken >= avail.slotsTotal
        ? 'day-full'
        : avail.slotsTaken > 0
          ? 'day-incomplete'
          : 'day-free'
      : hasShift
        ? 'opened'
        : '';
    cells.push({ empty: false, dateStr, dayNum: day, isSunday, isPast, dayClass, confirmed: hasShift });
  }
  return cells;
}

@Component({
  selector: 'app-roster',
  templateUrl: './roster.page.html',
  standalone: true,
  imports: [FormsModule, IonHeader, IonToolbar, IonTitle, IonContent, IonRefresher, IonRefresherContent, IonIcon, IonButton],
})
export class RosterPage implements OnInit {
  readonly auth = inject(AuthService);
  private readonly api = inject(ApiClient);
  private readonly shiftsRepo = inject(ShiftsRepository);
  private readonly sync = inject(SyncService);
  private readonly nav = inject(NavController);

  readonly availableDates = signal<AvailableShiftDateDto[]>([]);
  readonly pendingApplications = signal<ShiftApplicationDto[]>([]);
  readonly busy = signal(false);
  readonly feedback = signal<string | null>(null);
  readonly errorMsg = signal<string | null>(null);
  editEndTime = '17:00';

  readonly todayIso = getLibraryDateString(new Date(), 'Asia/Manila');
  private readonly todayYear = Number(this.todayIso.slice(0, 4));
  private readonly todayMonth = Number(this.todayIso.slice(5, 7)) - 1;

  readonly selectedDate = signal(
    isSundayIsoDate(this.todayIso) ? nextNonSundayIsoDate() : this.todayIso,
  );

  readonly rosterCalYear = signal(Number(this.selectedDate().slice(0, 4)));
  readonly rosterCalMonth = signal(Number(this.selectedDate().slice(5, 7)) - 1);
  readonly canGoPrevMonth = computed(
    () =>
      this.rosterCalYear() > this.todayYear ||
      (this.rosterCalYear() === this.todayYear && this.rosterCalMonth() > this.todayMonth),
  );
  readonly rosterMonthLabel = computed(() =>
    new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
      new Date(Date.UTC(this.rosterCalYear(), this.rosterCalMonth(), 1)),
    ),
  );

  readonly visibleShifts = computed(() => {
    const user = this.auth.currentUser();
    const activeShifts = this.shiftsRepo.shifts().filter((s) => s.status !== 'cancelled');
    return this.auth.role() === 'OIC' ? activeShifts : activeShifts.filter((s) => s.userId === user?.id);
  });

  readonly rosterCalendarCells = computed(() =>
    buildMonthCells(
      this.rosterCalYear(),
      this.rosterCalMonth(),
      new Map(this.availableDates().map((d) => [d.shiftDate, d])),
      new Set(this.visibleShifts().map((s) => s.shiftDate)),
      this.todayIso,
    ),
  );

  readonly dayShifts = computed(() =>
    this.visibleShifts().filter((s) => s.shiftDate === this.selectedDate()),
  );

  readonly selectedDayAvail = computed(() =>
    this.availableDates().find((d) => d.shiftDate === this.selectedDate()) ?? null,
  );

  readonly selectedDayCount = computed(() =>
    Math.max(this.selectedDayAvail()?.slotsTaken ?? 0, this.dayShifts().length),
  );

  ngOnInit(): void {
    void this.auth.ensureInitialized();
  }

  ionViewWillEnter(): void {
    void this.sync.syncNow().catch(() => undefined);
    void this.loadAvailableDates();
  }

  async handleRefresh(event: Event): Promise<void> {
    const refresher = event.target as { complete?: () => Promise<void> } | null;
    try {
      await Promise.all([
        this.sync.syncNow(true).catch(() => undefined),
        this.loadAvailableDates(),
      ]);
    } finally {
      await refresher?.complete?.();
    }
  }

  shiftRosterMonth(delta: number): void {
    const dt = new Date(Date.UTC(this.rosterCalYear(), this.rosterCalMonth() + delta, 1));
    const nextY = dt.getUTCFullYear();
    const nextM = dt.getUTCMonth();
    if (nextY < this.todayYear || (nextY === this.todayYear && nextM < this.todayMonth)) {
      return;
    }
    this.rosterCalYear.set(nextY);
    this.rosterCalMonth.set(nextM);
  }

  selectRosterDate(cell: CalendarCell): void {
    if (cell.empty || cell.isSunday || cell.isPast) return;
    this.selectedDate.set(cell.dateStr);
    const matching = this.availableDates().find((d) => d.shiftDate === cell.dateStr);
    this.editEndTime = matching?.endTime ?? '17:00';
    this.errorMsg.set(null);
    this.feedback.set(null);
  }

  async loadAvailableDates(): Promise<void> {
    if (this.auth.isOffline() || !this.auth.isAuthenticated()) return;
    try {
      const availRes = await firstValueFrom(
        this.api.get<{ dates: AvailableShiftDateDto[] }>('/available-dates', { endpointGroup: 'roster' }),
      );
      this.availableDates.set(availRes.dates);
      const sel = availRes.dates.find((d) => d.shiftDate === this.selectedDate());
      if (sel?.endTime) {
        this.editEndTime = sel.endTime;
      }
      if (this.auth.role() === 'OIC') {
        const appRes = await firstValueFrom(
          this.api.get<{ applications: ShiftApplicationDto[] }>('/shift-applications?status=pending', {
            endpointGroup: 'roster',
          }),
        );
        this.pendingApplications.set(appRes.applications);
      }
    } catch {
      // Offline / cache fallback silently preserves roster view
    }
  }

  async decideApplication(app: ShiftApplicationDto, action: 'approve' | 'reject'): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.errorMsg.set(null);
    this.feedback.set(null);
    try {
      await firstValueFrom(
        this.api.post<
          DecideShiftApplicationDto,
          { application: ShiftApplicationDto; createdShift: ShiftDto | null }
        >(`/shift-applications/${app.id}/decide`, { action }, { endpointGroup: 'roster' }),
      );
      this.feedback.set(
        action === 'approve'
          ? `Approved ${app.studentName} for ${app.shiftDate}.`
          : `Declined ${app.studentName} for ${app.shiftDate}.`,
      );
      await Promise.all([this.loadAvailableDates(), this.sync.syncNow(true).catch(() => undefined)]);
    } catch (err) {
      this.errorMsg.set(err instanceof Error ? err.message : 'Unable to process application.');
    } finally {
      this.busy.set(false);
    }
  }

  isMoreThanTwoDaysAway(shiftDate: string): boolean {
    const todayMs = new Date(`${this.todayIso}T00:00:00Z`).getTime();
    const shiftMs = new Date(`${shiftDate}T00:00:00Z`).getTime();
    return Math.floor((shiftMs - todayMs) / 86_400_000) > 2;
  }

  isCancelLocked(shiftDate: string): boolean {
    const todayMs = new Date(`${this.todayIso}T00:00:00Z`).getTime();
    const shiftMs = new Date(`${shiftDate}T00:00:00Z`).getTime();
    return Math.floor((shiftMs - todayMs) / 86_400_000) < 2;
  }

  async requestShift(dateItem: AvailableShiftDateDto): Promise<void> {
    if (this.busy() || this.auth.isOffline()) return;
    this.busy.set(true);
    this.errorMsg.set(null);
    this.feedback.set(null);
    try {
      const res = await firstValueFrom(
        this.api.post<CreateShiftApplicationDto, { application: ShiftApplicationDto }>(
          '/shift-applications',
          { availableDateId: dateItem.id },
          { endpointGroup: 'roster' },
        ),
      );
      this.feedback.set(
        res.application.status === 'pending'
          ? `Request submitted for ${dateItem.shiftDate}. Waiting for OIC approval.`
          : `Schedule confirmed for ${dateItem.shiftDate} (${this.formatHHmm(dateItem.startTime)}–${this.formatHHmm(dateItem.endTime)}).`,
      );
      await Promise.all([this.loadAvailableDates(), this.sync.syncNow(true).catch(() => undefined)]);
    } catch (err) {
      this.errorMsg.set(err instanceof Error ? err.message : 'Unable to book this duty date.');
    } finally {
      this.busy.set(false);
    }
  }

  async cancelApplication(appId: string): Promise<void> {
    if (this.busy() || this.auth.isOffline()) return;
    this.busy.set(true);
    this.errorMsg.set(null);
    this.feedback.set(null);
    try {
      await firstValueFrom(
        this.api.post<Record<string, never>, { application: ShiftApplicationDto }>(
          `/shift-applications/${appId}/cancel`,
          {},
          { endpointGroup: 'roster' },
        ),
      );
      this.feedback.set('Duty schedule cancelled. Slot reopened.');
      await Promise.all([this.loadAvailableDates(), this.sync.syncNow(true).catch(() => undefined)]);
    } catch (err) {
      this.errorMsg.set(err instanceof Error ? err.message : 'Unable to cancel duty.');
    } finally {
      this.busy.set(false);
    }
  }

  async openSelectedDate(): Promise<void> {
    if (this.busy()) return;
    const shiftDate = this.selectedDate();
    if (!shiftDate || isSundayIsoDate(shiftDate) || shiftDate < this.todayIso) return;
    this.busy.set(true);
    this.errorMsg.set(null);
    this.feedback.set(null);
    try {
      await firstValueFrom(
        this.api.post<CreateAvailableShiftDateDto, { date: AvailableShiftDateDto }>(
          '/available-dates',
          { shiftDate },
          { endpointGroup: 'roster' },
        ),
      );
      this.feedback.set(`Opened ${shiftDate} for student batch.`);
      await this.loadAvailableDates();
    } catch (err) {
      this.errorMsg.set(err instanceof Error ? err.message : 'Failed to open shift date.');
    } finally {
      this.busy.set(false);
    }
  }

  async toggleDateStatus(d: AvailableShiftDateDto): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.errorMsg.set(null);
    try {
      await firstValueFrom(
        this.api.patch<UpdateAvailableShiftDateDto, { date: AvailableShiftDateDto }>(
          `/available-dates/${d.id}`,
          { status: d.status === 'open' ? 'closed' : 'open' },
          { endpointGroup: 'roster' },
        ),
      );
      await this.loadAvailableDates();
    } catch (err) {
      this.errorMsg.set(err instanceof Error ? err.message : 'Unable to update date.');
    } finally {
      this.busy.set(false);
    }
  }

  async updateEndTime(d: AvailableShiftDateDto): Promise<void> {
    if (this.busy()) return;
    const nextEnd = this.editEndTime.trim();
    if (!/^\d{2}:\d{2}$/.test(nextEnd) || nextEnd < '08:00' || nextEnd > '17:00' || nextEnd <= d.startTime) {
      this.errorMsg.set('End time must be between 8:00 AM and 5:00 PM (and after 8:00 AM).');
      return;
    }
    this.busy.set(true);
    this.errorMsg.set(null);
    this.feedback.set(null);
    try {
      await firstValueFrom(
        this.api.patch<UpdateAvailableShiftDateDto, { date: AvailableShiftDateDto }>(
          `/available-dates/${d.id}`,
          { endTime: nextEnd },
          { endpointGroup: 'roster' },
        ),
      );
      this.feedback.set(`Updated end time to ${this.formatHHmm(nextEnd)}.`);
      await Promise.all([this.loadAvailableDates(), this.sync.syncNow().catch(() => undefined)]);
    } catch (err) {
      this.errorMsg.set(err instanceof Error ? err.message : 'Unable to update end time.');
    } finally {
      this.busy.set(false);
    }
  }

  formatHHmm(hhmm: string): string {
    const m = /^(\d{2}):(\d{2})$/.exec((hhmm ?? '').trim());
    if (!m) return hhmm;
    const h = Number(m[1]);
    const min = m[2];
    const suffix = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${min} ${suffix}`;
  }

  initials(name: string): string {
    return name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('');
  }

  dayStatusLabel(): string {
    const count = this.selectedDayCount();
    if (count >= 6) return 'Full';
    if (count > 0) return 'Incomplete';
    return 'Free';
  }

  dayStatusTone(): string {
    const count = this.selectedDayCount();
    if (count >= 6) return 'info';
    if (count > 0) return 'warn';
    return 'ok';
  }

  timeLabel(iso: string): string {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Manila',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  }

  chip(status: string): string {
    return status === 'completed' || status === 'approved' || status === 'open'
      ? 'ok'
      : status === 'missed' || status === 'rejected'
        ? 'bad'
        : status === 'in_progress' || status === 'pending'
          ? 'warn'
          : 'info';
  }

  open(id: string): void {
    void this.nav.navigateForward('/shift/' + id);
  }
}
