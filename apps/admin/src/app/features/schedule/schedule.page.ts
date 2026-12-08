import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  getLibraryDateString,
  type AvailableShiftDateDto,
  type DayOfWeek,
  type PublishScheduleResultDto,
  type ScheduleTemplateDto,
  type SectionDto,
  type ShiftApplicationDto,
} from '@vits/shared-types';
import { AdminApiService } from '../../core/admin-api.service';
import { AdminAuthService } from '../../core/admin-auth.service';

interface CalendarCell {
  empty: boolean;
  dateStr: string;
  dayNum: number;
  isSunday: boolean;
  isPast: boolean;
  dayStatus: '' | 'day-free' | 'day-incomplete' | 'day-full';
}

function nextNonSundayDate(): string {
  for (let offset = 1; offset <= 7; offset += 1) {
    const candidate = getLibraryDateString(new Date(Date.now() + offset * 86_400_000), 'Asia/Manila');
    if (new Date(`${candidate}T00:00:00Z`).getUTCDay() !== 0) return candidate;
  }
  return getLibraryDateString(new Date(Date.now() + 86_400_000), 'Asia/Manila');
}

function buildMonthCells(
  year: number,
  month: number,
  openedMap: Map<string, AvailableShiftDateDto>,
  todayIso: string,
): CalendarCell[] {
  const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const mondayLead = (firstDow + 6) % 7;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const cells: CalendarCell[] = [];
  for (let i = 0; i < mondayLead; i++) {
    cells.push({ empty: true, dateStr: `pad-${i}`, dayNum: 0, isSunday: false, isPast: false, dayStatus: '' });
  }
  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const isSunday = new Date(`${dateStr}T00:00:00Z`).getUTCDay() === 0;
    const isPast = dateStr < todayIso;
    const item = openedMap.get(dateStr);
    const dayStatus: CalendarCell['dayStatus'] = !item
      ? ''
      : item.slotsTaken >= item.slotsTotal
        ? 'day-full'
        : item.slotsTaken > 0
          ? 'day-incomplete'
          : 'day-free';
    cells.push({ empty: false, dateStr, dayNum: day, isSunday, isPast, dayStatus });
  }
  return cells;
}

@Component({
  selector: 'vits-admin-schedule',
  standalone: true,
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="admin-page-header">
      <div>
        <h1 class="admin-page-title">Schedule</h1>
      </div>
      <button type="button" class="admin-btn success" (click)="publish()" [disabled]="publishing() || templates().length === 0">
        {{ publishing() ? 'Publishing...' : 'Publish Semester Schedule' }}
      </button>
    </div>

    @if (publishResult(); as res) {
      <div class="vits-banner duty" role="status">
        Published {{ res.generatedShiftsCount }} shifts for semester {{ res.semesterId }} at {{ res.publishedAt }}.
      </div>
    }
    @if (bannerMsg()) {
      <div class="vits-banner duty" role="status">{{ bannerMsg() }}</div>
    }

    @if (loading()) {
      <div class="admin-state-box">Loading schedule & available shift dates...</div>
    } @else if (error()) {
      <div class="admin-state-box error" role="alert">
        <p>{{ error() }}</p>
        <button type="button" class="admin-btn secondary sm" (click)="load()">Retry</button>
      </div>
    } @else {
      <div class="vits-rules-strip">
        <span>8:00 AM – 5:00 PM</span>
        <span>1 batch/day · PLV CEIT Library</span>
        <span>4–6 students per batch</span>
        <span>20-hour semester cap</span>
        <span>2-day cancellation lock</span>
      </div>

      <div class="vits-card">
        <h2 class="vits-heading">Master Schedule — Open Dates</h2>
        <div class="vits-cal-legend">
          <span><i class="dot-free"></i> Open (0/6)</span>
          <span><i class="dot-incomplete"></i> Incomplete (1–5/6)</span>
          <span><i class="dot-full"></i> Full (6/6)</span>
        </div>
        <div class="vits-row" style="align-items: flex-start; justify-content: flex-start; gap: var(--vits-space-4); margin-bottom: var(--vits-space-4);">
          <div class="vits-cal">
            <div class="vits-cal-header">
              <button type="button" class="admin-btn secondary sm" [disabled]="!canGoPrevMonth()" (click)="shiftCalendarMonth(-1)">‹</button>
              <strong>{{ calendarMonthLabel() }}</strong>
              <button type="button" class="admin-btn secondary sm" (click)="shiftCalendarMonth(1)">›</button>
            </div>
            <div class="vits-cal-grid">
              <div class="vits-cal-dow">Mon</div>
              <div class="vits-cal-dow">Tue</div>
              <div class="vits-cal-dow">Wed</div>
              <div class="vits-cal-dow">Thu</div>
              <div class="vits-cal-dow">Fri</div>
              <div class="vits-cal-dow">Sat</div>
              <div class="vits-cal-dow sun">Sun</div>
              @for (cell of calendarCells(); track cell.dateStr) {
                @if (cell.empty) {
                  <div class="vits-cal-day empty"></div>
                } @else {
                  <button
                    type="button"
                    [class]="'vits-cal-day ' + cell.dayStatus"
                    [class.sunday]="cell.isSunday"
                    [class.past]="cell.isPast"
                    [class.selected]="!cell.isSunday && !cell.isPast && cell.dateStr === availDate()"
                    [disabled]="cell.isSunday || cell.isPast"
                    (click)="selectAvailDate(cell)"
                  >
                    {{ cell.dayNum }}
                  </button>
                }
              }
            </div>
          </div>
          <div class="vits-stack">
            <div>
              <strong>Selected Date:</strong> {{ availDate() }}
            </div>
            @if (isSelectedDateOpen()) {
              <div class="vits-muted">This date is already open.</div>
            }
            <button
              type="button"
              class="admin-btn"
              [disabled]="busy() || isSelectedDateOpen()"
              (click)="openAvailableDate()"
            >
              {{ isSelectedDateOpen() ? 'Already Open' : busy() ? 'Saving...' : '+ Open Selected Date' }}
            </button>
          </div>
        </div>

        @if (availableDates().length > 0) {
          <div class="admin-table-wrap">
            <table class="admin-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Schedule</th>
                  <th>Slots</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                @for (d of availableDates(); track d.id) {
                  <tr>
                    <td><strong>{{ d.shiftDate }}</strong></td>
                    <td>{{ formatHHmm(d.startTime) }} – {{ formatHHmm(d.endTime) }}</td>
                    <td>{{ d.slotsTaken }} / {{ d.slotsTotal }} filled</td>
                    <td>
                      <span [class]="'vits-chip ' + (d.status === 'open' ? 'ok' : 'warn')">{{ d.status }}</span>
                    </td>
                    <td>
                      <div class="vits-row" style="gap: 10px;">
                        <button type="button" class="admin-btn secondary sm" [disabled]="busy()" (click)="toggleAvailableStatus(d)">
                          {{ d.status === 'open' ? 'Close' : 'Reopen' }}
                        </button>
                        <button type="button" class="admin-btn danger sm" [disabled]="busy()" (click)="removeAvailableDate(d.id)">
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @else {
          <div class="vits-muted">No open shift dates.</div>
        }
      </div>

      <div class="vits-card">
        <div class="vits-row" style="justify-content: space-between; margin-bottom: 10px;">
          <h2 class="vits-heading" style="margin: 0;">
            Pending Student Shift Requests ({{ pendingApplications().length }})
          </h2>
        </div>
        @if (applications().length > 0) {
          <div class="admin-table-wrap">
            <table class="admin-table">
              <thead>
                <tr>
                  <th>Student</th>
                  <th>Date &amp; Section</th>
                  <th>Notes</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                @for (app of applications(); track app.id) {
                  <tr>
                    <td>
                      <strong>{{ app.studentName }}</strong>
                      <div class="vits-muted">{{ app.studentUniversityId }}</div>
                    </td>
                    <td>
                      {{ app.shiftDate }} ({{ app.startTime }}–{{ app.endTime }})
                      <div class="vits-muted">PLV CEIT Library</div>
                    </td>
                    <td>{{ app.notes || '—' }}</td>
                    <td>
                      <span [class]="'vits-chip ' + appStatusChip(app.status)">{{ app.status }}</span>
                    </td>
                    <td>
                      @if (app.status === 'pending') {
                        <div class="vits-row" style="gap: 10px;">
                          <button type="button" class="admin-btn success sm" [disabled]="busy()" (click)="decideApp(app.id, 'approve')">
                            Approve
                          </button>
                          <button type="button" class="admin-btn danger sm" [disabled]="busy()" (click)="decideApp(app.id, 'reject')">
                            Reject
                          </button>
                        </div>
                      } @else {
                        <span class="vits-muted">{{ app.decidedBy || '—' }}</span>
                      }
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        } @else {
          <div class="vits-muted">No student shift requests submitted yet.</div>
        }
      </div>

      <div class="vits-card">
        <h2 class="vits-heading">Add Weekly Recurring Shift Slot</h2>
        <form class="admin-toolbar" (ngSubmit)="addSlot()" style="margin-bottom: 0;">
          <select class="admin-select" name="day" [(ngModel)]="dayOfWeek">
            @for (d of days; track d) {
              <option [value]="d">{{ d }}</option>
            }
          </select>
          <input class="admin-input" type="time" name="start" min="08:00" max="17:00" [(ngModel)]="startTime" required />
          <input class="admin-input" type="time" name="end" min="08:00" max="17:00" [(ngModel)]="endTime" required />
          <input class="admin-input" type="number" name="slots" [(ngModel)]="slotsRequired" min="1" max="10" style="width: 84px;" />
          <button type="submit" class="admin-btn" [disabled]="busy()">+ Add Slot</button>
        </form>
      </div>

      <div class="admin-timetable">
        @for (day of days; track day) {
          <div class="admin-timetable-col">
            <strong>{{ day }}</strong>
            @for (slot of slotsForDay(day); track slot.id) {
              <div class="admin-slot-card">
                <div><strong>{{ slot.startTime }}–{{ slot.endTime }}</strong></div>
                <div class="vits-muted">PLV CEIT Library</div>
                <div class="vits-muted">Slots: {{ slot.slotsRequired }}</div>
                <button
                  type="button"
                  class="admin-btn danger sm"
                  style="margin-top: 6px;"
                  [disabled]="busy()"
                  (click)="removeSlot(slot.id)"
                >
                  Remove
                </button>
              </div>
            } @empty {
              <div class="vits-muted" style="margin-top: var(--vits-space-3);">No slots</div>
            }
          </div>
        }
        <div class="admin-timetable-col closed">
          <strong>Sun</strong>
          <div class="vits-muted" style="margin-top: var(--vits-space-3);">Closed</div>
        </div>
      </div>

      <div class="vits-card" style="margin-top: var(--vits-space-4);">
        <div class="vits-row" style="margin-bottom: var(--vits-space-3);">
          <h2 class="vits-heading" style="margin: 0;">Schedule Limits</h2>
          <span class="vits-chip info">System enforced</span>
        </div>
        <div class="admin-limit-grid">
          <div class="admin-limit-card">
            <span class="vits-muted">Daily batch</span>
            <strong>1 library</strong>
          </div>
          <div class="admin-limit-card">
            <span class="vits-muted">Students per batch</span>
            <strong>4–6</strong>
          </div>
          <div class="admin-limit-card">
            <span class="vits-muted">Semester duty cap</span>
            <strong>20 hours</strong>
          </div>
          <div class="admin-limit-card">
            <span class="vits-muted">Cancellation deadline</span>
            <strong>2 days before</strong>
          </div>
        </div>
      </div>
    }
  `,
})
export class SchedulePage implements OnInit {
  private readonly api = inject(AdminApiService);
  private readonly auth = inject(AdminAuthService);
  private readonly destroyRef = inject(DestroyRef);

  readonly days: DayOfWeek[] = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  readonly templates = signal<ScheduleTemplateDto[]>([]);
  readonly sections = signal<SectionDto[]>([]);
  readonly availableDates = signal<AvailableShiftDateDto[]>([]);
  readonly applications = signal<ShiftApplicationDto[]>([]);
  readonly pendingApplications = computed(() =>
    this.applications().filter((a) => a.status === 'pending'),
  );
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly publishing = signal(false);
  readonly error = signal<string | null>(null);
  readonly bannerMsg = signal<string | null>(null);
  readonly publishResult = signal<PublishScheduleResultDto | null>(null);

  sectionId = '';
  dayOfWeek: DayOfWeek = 'Tue';
  startTime = '08:00';
  endTime = '17:00';
  slotsRequired = 2;

  readonly todayIso = getLibraryDateString(new Date(), 'Asia/Manila');
  private readonly todayYear = Number(this.todayIso.slice(0, 4));
  private readonly todayMonth = Number(this.todayIso.slice(5, 7)) - 1;

  readonly availDate = signal(nextNonSundayDate());
  readonly isSelectedDateOpen = computed(() =>
    this.availableDates().some((d) => d.shiftDate === this.availDate()),
  );
  readonly calYear = signal(Number(this.availDate().slice(0, 4)));
  readonly calMonth = signal(Number(this.availDate().slice(5, 7)) - 1);
  readonly canGoPrevMonth = computed(
    () => this.calYear() > this.todayYear || (this.calYear() === this.todayYear && this.calMonth() > this.todayMonth),
  );
  readonly calendarMonthLabel = computed(() =>
    new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
      new Date(Date.UTC(this.calYear(), this.calMonth(), 1)),
    ),
  );
  readonly calendarCells = computed(() =>
    buildMonthCells(
      this.calYear(),
      this.calMonth(),
      new Map(this.availableDates().map((d) => [d.shiftDate, d])),
      this.todayIso,
    ),
  );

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

  selectAvailDate(cell: CalendarCell): void {
    if (cell.empty || cell.isSunday || cell.isPast) return;
    this.availDate.set(cell.dateStr);
  }

  ngOnInit(): void {
    void this.load();
    if (typeof window !== 'undefined') {
      const triggerRefresh = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (!this.loading() && !this.publishing()) {
          void this.load(true);
        }
      };
      const timer = setInterval(triggerRefresh, 10_000);
      window.addEventListener('focus', triggerRefresh);
      this.destroyRef.onDestroy(() => {
        clearInterval(timer);
        window.removeEventListener('focus', triggerRefresh);
      });
    }
  }

  async load(silent = false): Promise<void> {
    if (!silent) {
      this.loading.set(true);
      this.error.set(null);
    }
    try {
      const [tplRes, secRes, availRes, appRes] = await Promise.all([
        this.api.getScheduleTemplates(),
        this.api.getSections(),
        this.api.getAvailableDates(),
        this.api.getShiftApplications(),
      ]);
      this.templates.set(tplRes.templates);
      this.sections.set(secRes.sections);
      this.availableDates.set(availRes.dates);
      this.applications.set(appRes.applications);
      if (!this.sectionId && secRes.sections.length > 0) {
        this.sectionId = secRes.sections[0].id;
      }
    } catch (err) {
      if (!silent) {
        this.error.set(this.auth.extractErrorMessage(err));
      }
    } finally {
      if (!silent) {
        this.loading.set(false);
      }
    }
  }

  slotsForDay(day: DayOfWeek): ScheduleTemplateDto[] {
    return this.templates().filter((t) => t.dayOfWeek === day);
  }

  appStatusChip(status: ShiftApplicationDto['status']): string {
    return status === 'approved' ? 'ok' : status === 'pending' ? 'warn' : 'bad';
  }

  async openAvailableDate(): Promise<void> {
    const selectedDate = this.availDate();
    if (this.busy() || !selectedDate) return;
    if (selectedDate < this.todayIso) {
      this.error.set('Past dates cannot be opened.');
      return;
    }
    if (new Date(`${selectedDate}T00:00:00Z`).getUTCDay() === 0) {
      this.error.set('Sundays are unavailable. Please pick Monday through Saturday.');
      return;
    }
    if (this.isSelectedDateOpen()) {
      this.error.set('This date is already open for library duty.');
      return;
    }
    this.busy.set(true);
    this.error.set(null);
    this.bannerMsg.set(null);
    try {
      const res = await this.api.createAvailableDate({
        shiftDate: selectedDate,
      });
      this.bannerMsg.set(`Opened ${res.date.shiftDate} (8:00 AM – 5:00 PM, max 6 slots) for student requests.`);
      await this.load();
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  async toggleAvailableStatus(d: AvailableShiftDateDto): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await this.api.updateAvailableDate(d.id, { status: d.status === 'open' ? 'closed' : 'open' });
      await this.load();
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  async removeAvailableDate(id: string): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await this.api.deleteAvailableDate(id);
      await this.load();
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  async decideApp(id: string, action: 'approve' | 'reject'): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.bannerMsg.set(null);
    try {
      const res = await this.api.decideShiftApplication(id, { action });
      this.bannerMsg.set(
        action === 'approve'
          ? `Approved ${res.application.studentName} — shift scheduled automatically.`
          : `Declined ${res.application.studentName}'s shift request.`,
      );
      await this.load();
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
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

  async addSlot(): Promise<void> {
    if (this.busy()) return;
    if (this.startTime < '08:00' || this.endTime > '17:00' || this.endTime <= this.startTime) {
      this.error.set('Schedule slots must be between 8:00 AM and 5:00 PM.');
      return;
    }
    this.busy.set(true);
    try {
      await this.api.createScheduleTemplate({
        semesterId: 'sem-2026-1',
        sectionId: this.sectionId || 'sec-periodicals',
        dayOfWeek: this.dayOfWeek,
        startTime: this.startTime,
        endTime: this.endTime,
        slotsRequired: this.slotsRequired,
      });
      await this.load();
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  async removeSlot(id: string): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      await this.api.deleteScheduleTemplate(id);
      await this.load();
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
    } finally {
      this.busy.set(false);
    }
  }

  async publish(): Promise<void> {
    if (this.publishing()) return;
    this.publishing.set(true);
    try {
      this.publishResult.set(await this.api.publishSchedule('sem-2026-1'));
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
    } finally {
      this.publishing.set(false);
    }
  }
}
