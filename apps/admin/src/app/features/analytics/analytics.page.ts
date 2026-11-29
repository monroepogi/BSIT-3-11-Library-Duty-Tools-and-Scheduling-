import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type {
  AnalyticsTimeGrain,
  SemesterDto,
  WarehouseAttendanceIntegrityRowDto,
  WarehouseComplianceRowDto,
  WarehouseFreshnessDto,
  WarehouseRequestFunnelRowDto,
  WarehouseSectionTrendRowDto,
  WarehouseVisitorTrafficRowDto,
} from '@vits/shared-types';
import { AdminApiService } from '../../core/admin-api.service';
import { AdminAuthService } from '../../core/admin-auth.service';

const DOW_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

@Component({
  selector: 'vits-admin-analytics',
  standalone: true,
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="admin-page-header">
      <div>
        <h1 class="admin-page-title">OLAP Warehouse Analytics</h1>
        <div class="vits-muted">Pre-aggregated star-schema marts powered by the nightly ETL pipeline</div>
      </div>

      <div class="vits-row">
        <select
          class="vits-input"
          aria-label="Semester filter"
          [ngModel]="selectedSemester()"
          (ngModelChange)="onSemesterChange($event)"
        >
          <option value="">Active Semester</option>
          @for (sem of semesters(); track sem.id) {
            <option [value]="sem.id">{{ sem.name }}</option>
          }
        </select>

        <select
          class="vits-input"
          aria-label="Time grain filter"
          [ngModel]="selectedGrain()"
          (ngModelChange)="onGrainChange($event)"
        >
          <option value="day">Daily</option>
          <option value="week">Weekly</option>
          <option value="month">Monthly</option>
        </select>

        <button type="button" class="admin-btn secondary" (click)="load()" [disabled]="loading()">
          Refresh
        </button>
      </div>
    </div>

    @if (freshness(); as f) {
      <div
        class="vits-banner"
        [class.offline]="f.isStale"
        [class.duty]="!f.isStale"
        role="status"
      >
        <div>
          <strong>Data as of {{ f.lastRunFinishedAt || 'Not yet synced' }}</strong>
          <span class="vits-muted">
            • Warehouse: {{ f.warehouseTarget }}
            @if (f.lastRunStatus) {
              • Last ETL: {{ f.lastRunStatus }}
            }
            @if (f.ageHours !== null) {
              • Age: {{ f.ageHours }}h
            }
          </span>
        </div>
        <span class="vits-chip" [class.ok]="!f.isStale" [class.warn]="f.isStale">
          {{ f.isStale ? 'Stale / Attention Needed' : 'Fresh' }}
        </span>
      </div>
    }

    @if (loading()) {
      <div class="admin-state-box">Querying OLAP materialized views...</div>
    } @else if (error()) {
      <div class="admin-state-box error" role="alert">
        <p>{{ error() }}</p>
        <button type="button" class="admin-btn secondary sm" (click)="load()">Retry</button>
      </div>
    } @else {
      <div class="admin-kpi-grid">
        <div class="vits-card">
          <div class="vits-muted">Tracked Students</div>
          <div class="admin-kpi-value">{{ complianceRows().length }}</div>
          <span class="vits-chip info">dim_user (current)</span>
        </div>
        <div class="vits-card">
          <div class="vits-muted">Warehouse Rendered Hours</div>
          <div class="admin-kpi-value">{{ totalRenderedHours() }}h</div>
          <span class="vits-chip ok">mv_compliance</span>
        </div>
        <div class="vits-card">
          <div class="vits-muted">Section Periods</div>
          <div class="admin-kpi-value">{{ sectionRows().length }}</div>
          <span class="vits-chip info">{{ selectedGrain() }} grain</span>
        </div>
        <div class="vits-card">
          <div class="vits-muted">Flagged Integrity Rows</div>
          <div class="admin-kpi-value">{{ totalIntegrityFlags() }}</div>
          <span class="vits-chip" [class.ok]="totalIntegrityFlags() === 0" [class.warn]="totalIntegrityFlags() > 0">
            mv_attendance_integrity
          </span>
        </div>
      </div>

      <div class="admin-grid-2">
        <div class="vits-card">
          <h2 class="vits-heading">Section Rendered Hours Comparison</h2>
          @if (sectionSummary().length === 0) {
            <p class="vits-muted">No section trend facts loaded yet.</p>
          } @else {
            @for (sec of sectionSummary(); track sec.sectionId) {
              <div class="admin-chart-bar-row">
                <strong>{{ sec.sectionName }}</strong>
                <div class="admin-chart-track">
                  <div class="admin-chart-fill" [style.width.%]="sec.barPct"></div>
                </div>
                <span>{{ sec.renderedHours }}h ({{ sec.totalShifts }})</span>
              </div>
            }
          }
        </div>

        <div class="vits-card">
          <h2 class="vits-heading">Request Approval Funnel</h2>
          @if (funnelRows().length === 0) {
            <p class="vits-muted">No request funnel records in warehouse yet.</p>
          } @else {
            <div class="admin-table-wrap">
              <table class="admin-table">
                <thead>
                  <tr>
                    <th>Kind</th>
                    <th>Status</th>
                    <th>Count</th>
                    <th>Med. Endorse</th>
                    <th>Med. Decide</th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of funnelRows(); track row.requestKind + '-' + row.status) {
                    <tr>
                      <td>{{ row.requestKind }}</td>
                      <td><span class="vits-chip info">{{ row.status }}</span></td>
                      <td>{{ row.requestCount }}</td>
                      <td>{{ row.medianEndorseMinutes ?? '—' }}m</td>
                      <td>{{ row.medianDecideMinutes ?? '—' }}m</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </div>
      </div>

      <div class="vits-card">
        <h2 class="vits-heading">Student Duty Hours Compliance (OLAP)</h2>
        @if (complianceRows().length === 0) {
          <p class="vits-muted">No compliance rows available.</p>
        } @else {
          <div class="admin-table-wrap">
            <table class="admin-table">
              <thead>
                <tr>
                  <th>Student</th>
                  <th>University ID</th>
                  <th>Department</th>
                  <th>Rendered / Required</th>
                  <th>Completion</th>
                  <th>Shifts (Missed / Signed Off)</th>
                </tr>
              </thead>
              <tbody>
                @for (stu of complianceRows(); track stu.userId + '-' + stu.semesterId) {
                  <tr>
                    <td><strong>{{ stu.fullName }}</strong></td>
                    <td>{{ stu.universityId }}</td>
                    <td>{{ stu.department }}</td>
                    <td>{{ stu.renderedHours }}h / {{ stu.requiredHours }}h</td>
                    <td><span class="vits-chip info">{{ stu.completionPct }}%</span></td>
                    <td>{{ stu.totalShifts }} ({{ stu.missedShifts }} / {{ stu.signedOffShifts }})</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      </div>

      <div class="admin-grid-2">
        <div class="vits-card">
          <h2 class="vits-heading">Visitor &amp; Frontline Traffic Peak Hours</h2>
          @if (trafficRows().length === 0) {
            <p class="vits-muted">No visitor, baggage, or paper loan traffic loaded yet.</p>
          } @else {
            <div class="admin-table-wrap">
              <table class="admin-table">
                <thead>
                  <tr>
                    <th>Section</th>
                    <th>Type</th>
                    <th>Day / Hour</th>
                    <th>Entries</th>
                    <th>Avg Duration</th>
                  </tr>
                </thead>
                <tbody>
                  @for (tr of trafficRows(); track tr.sectionId + '-' + tr.activityType + '-' + tr.dayOfWeek + '-' + tr.eventHour) {
                    <tr>
                      <td>{{ tr.sectionName }}</td>
                      <td>{{ tr.activityType }}</td>
                      <td>{{ dayLabel(tr.dayOfWeek) }} {{ tr.eventHour }}:00</td>
                      <td>{{ tr.entryCount }}</td>
                      <td>{{ tr.avgDurationMinutes ?? '—' }}m</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </div>

        <div class="vits-card">
          <h2 class="vits-heading">Attendance Integrity &amp; Drift Audit</h2>
          @if (integrityRows().length === 0) {
            <p class="vits-muted">No attendance discrepancies recorded in warehouse.</p>
          } @else {
            <div class="admin-table-wrap">
              <table class="admin-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>OIC</th>
                    <th>Type / Severity</th>
                    <th>Open / Total</th>
                  </tr>
                </thead>
                <tbody>
                  @for (ir of integrityRows(); track ir.dateKey + '-' + ir.oicLabel + '-' + ir.type) {
                    <tr>
                      <td>{{ ir.fullDate }}</td>
                      <td>{{ ir.oicLabel }}</td>
                      <td>{{ ir.type }} ({{ ir.severity }})</td>
                      <td>{{ ir.openCount }} / {{ ir.totalCount }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </div>
      </div>
    }
  `,
})
export class AnalyticsPage implements OnInit {
  private readonly api = inject(AdminApiService);
  private readonly auth = inject(AdminAuthService);

  readonly semesters = signal<SemesterDto[]>([]);
  readonly selectedSemester = signal('');
  readonly selectedGrain = signal<AnalyticsTimeGrain>('day');

  readonly freshness = signal<WarehouseFreshnessDto | null>(null);
  readonly complianceRows = signal<WarehouseComplianceRowDto[]>([]);
  readonly sectionRows = signal<WarehouseSectionTrendRowDto[]>([]);
  readonly funnelRows = signal<WarehouseRequestFunnelRowDto[]>([]);
  readonly trafficRows = signal<WarehouseVisitorTrafficRowDto[]>([]);
  readonly integrityRows = signal<WarehouseAttendanceIntegrityRowDto[]>([]);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);

  readonly totalRenderedHours = computed(() =>
    Math.round(this.complianceRows().reduce((acc, r) => acc + r.renderedHours, 0) * 10) / 10,
  );

  readonly totalIntegrityFlags = computed(() =>
    this.integrityRows().reduce((acc, r) => acc + r.totalCount, 0),
  );

  readonly sectionSummary = computed(() => {
    const agg = new Map<string, { sectionId: string; sectionName: string; renderedHours: number; totalShifts: number }>();
    for (const r of this.sectionRows()) {
      const cur = agg.get(r.sectionId) ?? {
        sectionId: r.sectionId,
        sectionName: r.sectionName,
        renderedHours: 0,
        totalShifts: 0,
      };
      cur.renderedHours = Math.round((cur.renderedHours + r.renderedHours) * 100) / 100;
      cur.totalShifts += r.totalShifts;
      agg.set(r.sectionId, cur);
    }
    const list = Array.from(agg.values());
    const maxHours = Math.max(1, ...list.map((s) => s.renderedHours));
    return list.map((s) => ({
      ...s,
      barPct: Math.min(100, Math.round((s.renderedHours / maxHours) * 100)),
    }));
  });

  ngOnInit(): void {
    void this.loadInitial();
  }

  dayLabel(dow: number): string {
    return DOW_LABELS[dow] ?? String(dow);
  }

  onSemesterChange(semId: string): void {
    this.selectedSemester.set(semId);
    void this.load();
  }

  onGrainChange(grain: AnalyticsTimeGrain): void {
    this.selectedGrain.set(grain);
    void this.load();
  }

  private async loadInitial(): Promise<void> {
    try {
      const semRes = await this.api.getSemesters();
      this.semesters.set(semRes.semesters);
    } catch {
      // Non-fatal: analytics queries still run with active semester
    }
    await this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    const sem = this.selectedSemester() || undefined;
    const grain = this.selectedGrain();
    try {
      const [fresh, comp, secs, funnel, traffic, integrity] = await Promise.all([
        this.api.getAnalyticsFreshness(),
        this.api.getAnalyticsCompliance(sem),
        this.api.getAnalyticsSections({ grain }),
        this.api.getAnalyticsRequestFunnel(sem),
        this.api.getAnalyticsVisitorTraffic(),
        this.api.getAnalyticsAttendanceIntegrity(),
      ]);
      this.freshness.set(fresh);
      this.complianceRows.set(comp.students);
      this.sectionRows.set(secs.rows);
      this.funnelRows.set(funnel.rows);
      this.trafficRows.set(traffic.rows);
      this.integrityRows.set(integrity.rows);
    } catch (err) {
      this.error.set(this.auth.extractErrorMessage(err));
    } finally {
      this.loading.set(false);
    }
  }
}
