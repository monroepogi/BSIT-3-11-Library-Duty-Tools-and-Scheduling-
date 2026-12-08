import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import {
  IonButton,
  IonButtons,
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
  type CreateShiftApplicationDto,
  type ShiftApplicationDto,
  type ShiftDto,
  type VisitorLogSummaryDto,
} from '@vits/shared-types';
import { AuthService } from '../../../core/auth.service';
import { NotificationsService } from '../../../core/notifications.service';
import { OutboxRepository, ShiftsRepository } from '../../../core/db/repositories';
import { SyncService } from '../../../core/sync/sync.service';
import { ThemeService } from '../../../core/theme.service';

interface HomeCalCell {
  empty: boolean;
  dateStr: string;
  dayNum: number;
  isSunday: boolean;
  isPast: boolean;
  dayClass: string;
  avail: AvailableShiftDateDto | null;
  confirmedByMe: boolean;
}

function buildHomeCalendarCells(
  year: number,
  month: number,
  availMap: Map<string, AvailableShiftDateDto>,
  confirmedDates: Set<string>,
  todayIso: string,
): HomeCalCell[] {
  const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const mondayLead = (firstDow + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cells: HomeCalCell[] = [];
  for (let i = 0; i < mondayLead; i++) {
    cells.push({
      empty: true,
      dateStr: `pad-${i}`,
      dayNum: 0,
      isSunday: false,
      isPast: false,
      dayClass: '',
      avail: null,
      confirmedByMe: false,
    });
  }
  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const isSunday = new Date(`${dateStr}T00:00:00Z`).getUTCDay() === 0;
    const isPast = dateStr < todayIso;
    const avail = availMap.get(dateStr) ?? null;
    const confirmedByMe = confirmedDates.has(dateStr);
    const dayClass = !avail
      ? ''
      : avail.slotsTaken >= avail.slotsTotal
        ? 'day-full'
        : avail.slotsTaken > 0
          ? 'day-incomplete'
          : 'day-free';
    cells.push({
      empty: false,
      dateStr,
      dayNum: day,
      isSunday,
      isPast,
      dayClass,
      avail,
      confirmedByMe,
    });
  }
  return cells;
}

@Component({
  selector: 'app-home',
  templateUrl: './home.page.html',
  standalone: true,
  imports: [IonHeader, IonToolbar, IonTitle, IonButtons, IonButton, IonContent, IonRefresher, IonRefresherContent, IonIcon],
})
export class HomePage implements OnInit {
  readonly auth = inject(AuthService);
  readonly sync = inject(SyncService);
  readonly notifications = inject(NotificationsService);
  readonly theme = inject(ThemeService);
  private readonly api = inject(ApiClient, { optional: true });
  private readonly outbox = inject(OutboxRepository);
  private readonly shiftsRepo = inject(ShiftsRepository);
  private readonly nav = inject(NavController);
  private readonly destroyRef = inject(DestroyRef);

  readonly panel = signal('overview');
  readonly unreadOnly = signal(false);
  readonly expandedAlert = signal<string | null>(null);
  readonly dateSheet = signal(false);
  readonly clock = signal(Date.now());
  readonly panels = [
    { id: 'overview', label: 'Overview' },
    { id: 'apply', label: 'Apply' },
    { id: 'history', label: 'History' },
    { id: 'alerts', label: 'Alerts' },
  ];
  readonly weekdays = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

  readonly availableDates = signal<AvailableShiftDateDto[]>([]);
  readonly selectedCalDate = signal<string | null>(null);
  readonly selectedStudentDetail = signal<(ShiftDto & { pendingSync: boolean }) | null>(null);
  readonly oicSummary = signal<VisitorLogSummaryDto | null>(null);
  readonly scheduleBusy = signal(false);
  readonly scheduleFeedback = signal<string | null>(null);
  readonly scheduleError = signal<string | null>(null);

  readonly todayIso = getLibraryDateString(new Date(), 'Asia/Manila');
  private readonly todayYear = Number(this.todayIso.slice(0, 4));
  private readonly todayMonth = Number(this.todayIso.slice(5, 7)) - 1;
  readonly calYear = signal(this.todayYear);
  readonly calMonth = signal(this.todayMonth);
  readonly canGoPrevMonth = computed(
    () => this.calYear() > this.todayYear || (this.calYear() === this.todayYear && this.calMonth() > this.todayMonth),
  );
  readonly calendarMonthLabel = computed(() =>
    new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
      new Date(Date.UTC(this.calYear(), this.calMonth(), 1)),
    ),
  );

  readonly guidelines = [
    { icon: 'time-outline', title: 'Arrive by 8:00 AM', desc: 'Daily batch begins 8:00 AM at PLV CEIT Library.' },
    { icon: 'shield-checkmark-outline', title: 'Wear Library Duty ID', desc: 'Visible 8:00 AM–5:00 PM.' },
    { icon: 'camera-outline', title: 'Before & after photos', desc: 'Snap desk before 8 AM & after 5 PM.' },
    { icon: 'mail-outline', title: '2-day cancellation rule', desc: 'Locks within 2 days of duty.' },
    { icon: 'log-out-outline', title: 'No-show = 1-sem ban', desc: 'Unexcused absence blocks slots.' },
  ];

  readonly visibleNotifications = computed(() =>
    this.notifications.notifications().filter((n) => !this.unreadOnly() || !n.readAt),
  );

  readonly nextShift = computed(() => {
    const uid = this.auth.currentUser()?.id;
    return this.shiftsRepo
      .shifts()
      .filter((s) => s.userId === uid && (s.status === 'in_progress' || (s.status === 'scheduled' && s.shiftDate >= this.todayIso)))
      .sort((a, b) => Number(b.status === 'in_progress') - Number(a.status === 'in_progress') || a.shiftDate.localeCompare(b.shiftDate))[0];
  });

  readonly liveDutyMinutes = computed(() => {
    const s = this.nextShift();
    const start = s?.attendance?.checkInAt;
    return s?.status === 'in_progress' && start ? Math.max(0, Math.floor((this.clock() - Date.parse(start)) / 60000)) : 0;
  });

  readonly confirmedUpcoming = computed(() => {
    const uid = this.auth.currentUser()?.id;
    return this.shiftsRepo
      .shifts()
      .filter((s) => s.userId === uid && (s.status === 'scheduled' || s.status === 'in_progress'))
      .sort((a, b) => a.shiftDate.localeCompare(b.shiftDate));
  });

  readonly dutyHistory = computed(() =>
    this.shiftsRepo
      .shifts()
      .filter((s) => s.userId === this.auth.currentUser()?.id)
      .sort((a, b) => b.shiftDate.localeCompare(a.shiftDate)),
  );

  readonly calendarCells = computed(() => {
    const availMap = new Map(this.availableDates().map((d) => [d.shiftDate, d]));
    const confirmedSet = new Set(this.confirmedUpcoming().map((s) => s.shiftDate));
    return buildHomeCalendarCells(this.calYear(), this.calMonth(), availMap, confirmedSet, this.todayIso);
  });

  readonly selectedDayAvail = computed(() => {
    const sel = this.selectedCalDate();
    if (!sel) return null;
    return this.availableDates().find((d) => d.shiftDate === sel) ?? null;
  });

  readonly clockedIn = computed(() =>
    this.shiftsRepo
      .shifts()
      .filter((s) => s.status === 'in_progress')
      .map((s) => ({ name: s.userFullName, pendingSync: s.pendingSync })),
  );

  readonly todayBatch = computed(() => {
    const order: Record<string, number> = {
      in_progress: 0,
      scheduled: 1,
      completed: 2,
      missed: 3,
      excused: 4,
      swapped: 5,
      cancelled: 6,
    };
    return this.shiftsRepo
      .shifts()
      .filter((s) => s.status !== 'cancelled' && (s.shiftDate === this.todayIso || s.status === 'in_progress'))
      .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
  });

  readonly coveragePct = computed(() => {
    const active = Math.max(this.clockedIn().length, 0);
    return Math.min(100, Math.round((active / 6) * 100));
  });

  readonly hoursDone = computed(() => {
    const summaryMin = this.shiftsRepo.hoursSummary()?.renderedMinutes ?? 0;
    return Math.round((summaryMin / 60) * 10) / 10;
  });
  readonly hoursRequired = computed(() => {
    const capMin = this.shiftsRepo.hoursSummary()?.semesterCapMinutes ?? 1200;
    return Math.min(20, Math.round(capMin / 60)) || 20;
  });
  readonly remainingHours = computed(() => Math.max(0, Math.round((this.hoursRequired() - this.hoursDone()) * 10) / 10));
  readonly percent = computed(() => {
    const req = this.hoursRequired();
    return req ? Math.min(100, Math.round((this.hoursDone() / req) * 100)) : 0;
  });

  ngOnInit(): void {
    void this.auth.ensureInitialized().then(() => this.loadRoleHomeData());
    if (typeof window !== 'undefined') {
      const triggerRefresh = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        this.clock.set(Date.now());
        if (!this.scheduleBusy() && this.auth.isAuthenticated() && !this.auth.isOffline()) {
          void this.loadRoleHomeData();
          void this.notifications.refresh();
        }
      };
      const timer = setInterval(triggerRefresh, 8_000);
      window.addEventListener('focus', triggerRefresh);
      this.destroyRef.onDestroy(() => {
        clearInterval(timer);
        window.removeEventListener('focus', triggerRefresh);
      });
    }
  }

  ionViewWillEnter(): void {
    this.clock.set(Date.now());
    void this.sync.syncNow().catch(() => undefined);
    void this.notifications.refresh();
    void this.loadRoleHomeData();
  }

  async handleRefresh(event: Event): Promise<void> {
    const refresher = event.target as { complete?: () => Promise<void> } | null;
    try {
      this.clock.set(Date.now());
      await Promise.all([
        this.sync.syncNow(true).catch(() => undefined),
        this.notifications.refresh(),
        this.loadRoleHomeData(),
      ]);
    } finally {
      await refresher?.complete?.();
    }
  }

  openAlerts(): void {
    this.panel.set('alerts');
    void this.notifications.refresh();
  }

  toggleAlert(id: string): void {
    this.expandedAlert.set(this.expandedAlert() === id ? null : id);
    void this.notifications.markRead(id);
  }

  verifiedHours(s: ShiftDto): number {
    const a = s.attendance;
    if (a.verificationStatus !== 'verified' || !a.checkInAt || !a.checkOutAt) return 0;
    const rawMins = Math.max(0, Math.round((Date.parse(a.checkOutAt) - Date.parse(a.checkInAt)) / 60_000));
    const creditedMins = rawMins === 540 ? 600 : rawMins;
    return Math.round((creditedMins / 60) * 10) / 10;
  }

  private async loadRoleHomeData(): Promise<void> {
    if (this.auth.role() === 'STUDENT') {
      await this.loadAvailableDates();
    } else if (this.auth.role() === 'OIC') {
      await this.loadOicSummary();
    }
  }

  async loadAvailableDates(): Promise<void> {
    if (!this.api || this.auth.role() !== 'STUDENT' || this.auth.isOffline() || !this.auth.isAuthenticated()) {
      return;
    }
    try {
      const res = await firstValueFrom(
        this.api.get<{ dates: AvailableShiftDateDto[] }>('/available-dates', { endpointGroup: 'roster' }),
      );
      this.availableDates.set(res.dates);
    } catch {
      // Offline / cache fallback silently preserves home cards
    }
  }

  async loadOicSummary(): Promise<void> {
    if (!this.api || this.auth.role() !== 'OIC' || this.auth.isOffline() || !this.auth.isAuthenticated()) {
      return;
    }
    try {
      const res = await firstValueFrom(
        this.api.get<VisitorLogSummaryDto>('/visitor-log/summary', { endpointGroup: 'visitors' }),
      );
      this.oicSummary.set(res);
    } catch {
      // Offline fallback silently ignores live log summary refresh
    }
  }

  shiftCalendarMonth(delta: number): void {
    const dt = new Date(Date.UTC(this.calYear(), this.calMonth() + delta, 1));
    const nextY = dt.getUTCFullYear();
    const nextM = dt.getUTCMonth();
    if (nextY < this.todayYear || (nextY === this.todayYear && nextM < this.todayMonth)) {
      return;
    }
    this.calYear.set(nextY);
    this.calMonth.set(nextM);
  }

  selectCalendarDay(cell: HomeCalCell): void {
    if (cell.empty || cell.isSunday || cell.isPast) return;
    this.selectedCalDate.set(cell.dateStr);
    this.dateSheet.set(true);
    this.scheduleError.set(null);
    this.scheduleFeedback.set(null);
  }

  isCancelLocked(shiftDate: string): boolean {
    const todayMs = new Date(`${this.todayIso}T00:00:00Z`).getTime();
    const shiftMs = new Date(`${shiftDate}T00:00:00Z`).getTime();
    return Math.floor((shiftMs - todayMs) / 86_400_000) < 2;
  }

  isMoreThanTwoDaysAway(shiftDate: string): boolean {
    const todayMs = new Date(`${this.todayIso}T00:00:00Z`).getTime();
    const shiftMs = new Date(`${shiftDate}T00:00:00Z`).getTime();
    return Math.floor((shiftMs - todayMs) / 86_400_000) > 2;
  }

  matchingApplicationForShift(shiftDate: string): AvailableShiftDateDto | null {
    return (
      this.availableDates().find(
        (d) => d.shiftDate === shiftDate && Boolean(d.myApplicationId) && d.myApplicationStatus !== 'cancelled',
      ) ?? null
    );
  }

  async requestShift(dateItem: AvailableShiftDateDto): Promise<void> {
    if (this.scheduleBusy() || !this.api) return;
    this.scheduleBusy.set(true);
    this.scheduleError.set(null);
    this.scheduleFeedback.set(null);
    try {
      const res = await firstValueFrom(
        this.api.post<CreateShiftApplicationDto, { application: ShiftApplicationDto }>(
          '/shift-applications',
          { availableDateId: dateItem.id },
          { endpointGroup: 'roster' },
        ),
      );
      this.dateSheet.set(false);
      this.scheduleFeedback.set(
        res.application.status === 'pending'
          ? `Request submitted for ${dateItem.shiftDate}. Waiting for OIC approval.`
          : `Schedule confirmed for ${dateItem.shiftDate} (${this.formatHHmm(dateItem.startTime)} – ${this.formatHHmm(dateItem.endTime)}) and added to Home.`,
      );
      await Promise.all([this.loadAvailableDates(), this.sync.syncNow().catch(() => undefined)]);
    } catch (err) {
      this.scheduleError.set(err instanceof Error ? err.message : 'Unable to confirm schedule.');
    } finally {
      this.scheduleBusy.set(false);
    }
  }

  async cancelApplication(appId: string): Promise<void> {
    if (this.scheduleBusy() || !this.api) return;
    this.scheduleBusy.set(true);
    this.scheduleError.set(null);
    this.scheduleFeedback.set(null);
    try {
      await firstValueFrom(
        this.api.post<Record<string, never>, { application: ShiftApplicationDto }>(
          `/shift-applications/${appId}/cancel`,
          {},
          { endpointGroup: 'roster' },
        ),
      );
      this.dateSheet.set(false);
      this.scheduleFeedback.set('Duty cancelled. That day now has an open slot again.');
      await Promise.all([this.loadAvailableDates(), this.sync.syncNow().catch(() => undefined)]);
    } catch (err) {
      this.scheduleError.set(err instanceof Error ? err.message : 'Unable to cancel duty.');
    } finally {
      this.scheduleBusy.set(false);
    }
  }

  statusChip(status: string): string {
    if (status === 'approved' || status === 'open' || status === 'in_progress' || status === 'completed') return 'ok';
    if (status === 'pending' || status === 'scheduled') return 'info';
    return 'bad';
  }

  openStudentDetail(shift: ShiftDto & { pendingSync: boolean }): void {
    this.selectedStudentDetail.set(shift);
  }

  closeStudentDetail(): void {
    this.selectedStudentDetail.set(null);
  }

  initials(name: string): string {
    return name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('');
  }

  formatTime(iso?: string | null): string {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'Asia/Manila',
    }).format(d);
  }

  formatHHmm(hhmm: string): string {
    const m = /^(\d{2}):(\d{2})$/.exec((hhmm ?? '').trim());
    if (!m) return hhmm;
    const h = Number(m[1]);
    const suffix = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${m[2]} ${suffix}`;
  }

  formatTimeRange(s: ShiftDto): string {
    const start = this.formatTime(s.startsAt);
    const end = this.formatTime(s.endsAt);
    return start !== '—' && end !== '—' ? `${start}–${end}` : '8:00 AM–5:00 PM';
  }

  dismissFailedOps(): void {
    void this.outbox.clearFailedOps();
  }

  go(url: string): void {
    void this.nav.navigateForward(url);
  }
}
