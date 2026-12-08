import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ApiClient } from '@vits/shared-network';
import {
  ALLOWED_DEPARTMENTS,
  type AnalyticsTimeGrain,
  AvailableShiftDateDto,
  BulkCsvImportResultDto,
  ComplianceExportResponseDto,
  ComplianceReportDto,
  CreateAvailableShiftDateDto,
  CreateScheduleTemplateDto,
  CreateSectionDto,
  CreateSemesterDto,
  CreateUserDto,
  CreateUserResponseDto,
  CsvImportRowDto,
  DecideRequestDto,
  DecideShiftApplicationDto,
  DiscrepancyDto,
  DualDatabaseHealthDto,
  HourCapDto,
  LeaveRequestDto,
  PublishScheduleResultDto,
  ResolveDiscrepancyDto,
  ScheduleTemplateDto,
  SectionDto,
  SemesterDto,
  ShiftApplicationDto,
  ShiftDto,
  SwapRequestDto,
  SyncBatchDto,
  UpdateAvailableShiftDateDto,
  UpdateUserDto,
  UserProfileDto,
  WarehouseAttendanceIntegrityResponseDto,
  WarehouseComplianceResponseDto,
  WarehouseFreshnessDto,
  WarehouseRequestFunnelResponseDto,
  WarehouseSectionsResponseDto,
  WarehouseVisitorTrafficResponseDto,
} from '@vits/shared-types';

const VALID_ROLES = new Set(['student', 'oic', 'admin']);
const VALID_DEPARTMENTS = new Set<string>(ALLOWED_DEPARTMENTS);

export function parseUsersCsv(csvText: string): CsvImportRowDto[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return [];

  const startIdx = lines[0].toLowerCase().includes('email') ? 1 : 0;
  const seenEmails = new Set<string>();
  const rows: CsvImportRowDto[] = [];

  for (let i = startIdx; i < lines.length; i++) {
    const cols = lines[i].split(',').map((c) => c.trim());
    const [universityId = '', fullName = '', email = '', role = '', department = ''] = cols;
    const errors: string[] = [];

    if (!universityId) {
      errors.push('Missing university ID');
    } else if (!/^[0-9-]+$/.test(universityId)) {
      errors.push('University ID may only contain numbers and hyphens (-)');
    }
    if (!fullName) errors.push('Missing full name');
    if (!email || !email.includes('@')) errors.push('Invalid email address');
    if (!VALID_ROLES.has(role.toLowerCase())) {
      errors.push(`Invalid role "${role || '(empty)'}" (use student, oic, or admin)`);
    }
    if (!department) {
      errors.push('Missing department');
    } else if (!VALID_DEPARTMENTS.has(department)) {
      errors.push(`Invalid department "${department}"`);
    }

    const normalizedEmail = email.toLowerCase();
    if (normalizedEmail && seenEmails.has(normalizedEmail)) {
      errors.push('Duplicate email within CSV');
    }
    if (normalizedEmail) seenEmails.add(normalizedEmail);

    rows.push({
      rowNumber: i + 1,
      universityId,
      fullName,
      email,
      role: role.toLowerCase(),
      department,
      errors,
    });
  }
  return rows;
}

export function parseUsersJson(jsonText: string): CsvImportRowDto[] {
  const trimmed = jsonText.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [
      {
        rowNumber: 1,
        universityId: '',
        fullName: '',
        email: '',
        role: '',
        department: '',
        errors: ['Invalid JSON syntax (expected an array of user objects)'],
      },
    ];
  }
  if (!Array.isArray(parsed)) {
    return [
      {
        rowNumber: 1,
        universityId: '',
        fullName: '',
        email: '',
        role: '',
        department: '',
        errors: ['JSON root must be an array of user objects'],
      },
    ];
  }

  const seenEmails = new Set<string>();
  return parsed.map((raw, idx) => {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const universityId = String(item['universityId'] ?? item['university_id'] ?? '').trim();
    const fullName = String(item['fullName'] ?? item['full_name'] ?? '').trim();
    const email = String(item['email'] ?? '').trim();
    const role = String(item['role'] ?? '').trim().toLowerCase();
    const department = String(item['department'] ?? '').trim();
    const errors: string[] = [];

    if (!universityId) {
      errors.push('Missing university ID');
    } else if (!/^[0-9-]+$/.test(universityId)) {
      errors.push('University ID may only contain numbers and hyphens (-)');
    }
    if (!fullName) errors.push('Missing full name');
    if (!email || !email.includes('@')) errors.push('Invalid email address');
    if (!VALID_ROLES.has(role)) {
      errors.push(`Invalid role "${role || '(empty)'}" (use student, oic, or admin)`);
    }
    if (!department) {
      errors.push('Missing department');
    } else if (!VALID_DEPARTMENTS.has(department)) {
      errors.push(`Invalid department "${department}"`);
    }

    const normalizedEmail = email.toLowerCase();
    if (normalizedEmail && seenEmails.has(normalizedEmail)) {
      errors.push('Duplicate email within JSON');
    }
    if (normalizedEmail) seenEmails.add(normalizedEmail);

    return {
      rowNumber: idx + 1,
      universityId,
      fullName,
      email,
      role,
      department,
      errors,
    };
  });
}

@Injectable({ providedIn: 'root' })
export class AdminApiService {
  private readonly api = inject(ApiClient);

  getComplianceReport(): Promise<ComplianceReportDto> {
    return firstValueFrom(
      this.api.get<ComplianceReportDto>('/admin/reports/compliance', { endpointGroup: 'audit' }),
    );
  }

  exportComplianceReport(
    format: 'csv' | 'pdf',
    semesterId?: string,
  ): Promise<ComplianceExportResponseDto> {
    return firstValueFrom(
      this.api.get<ComplianceExportResponseDto>('/admin/reports/compliance', {
        endpointGroup: 'audit',
        params: {
          format,
          ...(semesterId ? { semester: semesterId } : {}),
        },
      }),
    );
  }

  getUsers(): Promise<{ users: UserProfileDto[] }> {
    return firstValueFrom(
      this.api.get<{ users: UserProfileDto[] }>('/admin/users', { endpointGroup: 'admin' }),
    );
  }

  createUser(dto: CreateUserDto): Promise<CreateUserResponseDto> {
    return firstValueFrom(
      this.api.post<CreateUserDto, CreateUserResponseDto>('/admin/users', dto, {
        endpointGroup: 'admin',
      }),
    );
  }

  updateUser(id: string, dto: UpdateUserDto): Promise<CreateUserResponseDto> {
    return firstValueFrom(
      this.api.patch<UpdateUserDto, CreateUserResponseDto>(`/admin/users/${id}`, dto, {
        endpointGroup: 'admin',
      }),
    );
  }

  importUsersCsv(rows: CsvImportRowDto[]): Promise<BulkCsvImportResultDto> {
    return firstValueFrom(
      this.api.post<{ rows: CsvImportRowDto[] }, BulkCsvImportResultDto>(
        '/admin/users/import',
        { rows },
        { endpointGroup: 'admin' },
      ),
    );
  }

  getSemesters(): Promise<{ semesters: SemesterDto[] }> {
    return firstValueFrom(
      this.api.get<{ semesters: SemesterDto[] }>('/admin/semesters', { endpointGroup: 'admin' }),
    );
  }

  createSemester(dto: CreateSemesterDto): Promise<SemesterDto> {
    return firstValueFrom(
      this.api.post<CreateSemesterDto, SemesterDto>('/admin/semesters', dto, {
        endpointGroup: 'admin',
      }),
    );
  }

  activateSemester(id: string): Promise<SemesterDto> {
    return firstValueFrom(
      this.api.patch<Record<string, never>, SemesterDto>(
        `/admin/semesters/${id}/activate`,
        {},
        { endpointGroup: 'admin' },
      ),
    );
  }

  getHourCaps(): Promise<HourCapDto> {
    return firstValueFrom(this.api.get<HourCapDto>('/admin/hour-caps', { endpointGroup: 'admin' }));
  }

  updateHourCaps(dto: Partial<HourCapDto>): Promise<HourCapDto> {
    return firstValueFrom(
      this.api.put<Partial<HourCapDto>, HourCapDto>('/admin/hour-caps', dto, {
        endpointGroup: 'admin',
      }),
    );
  }

  getSections(): Promise<{ sections: SectionDto[] }> {
    return firstValueFrom(
      this.api.get<{ sections: SectionDto[] }>('/admin/sections', { endpointGroup: 'admin' }),
    );
  }

  createSection(dto: CreateSectionDto): Promise<SectionDto> {
    return firstValueFrom(
      this.api.post<CreateSectionDto, SectionDto>('/admin/sections', dto, {
        endpointGroup: 'admin',
      }),
    );
  }

  getScheduleTemplates(): Promise<{ templates: ScheduleTemplateDto[] }> {
    return firstValueFrom(
      this.api.get<{ templates: ScheduleTemplateDto[] }>('/admin/schedule-templates', {
        endpointGroup: 'admin',
      }),
    );
  }

  createScheduleTemplate(dto: CreateScheduleTemplateDto): Promise<ScheduleTemplateDto> {
    return firstValueFrom(
      this.api.post<CreateScheduleTemplateDto, ScheduleTemplateDto>(
        '/admin/schedule-templates',
        dto,
        { endpointGroup: 'admin' },
      ),
    );
  }

  deleteScheduleTemplate(id: string): Promise<{ deleted: boolean }> {
    return firstValueFrom(
      this.api.delete<{ deleted: boolean }>(`/admin/schedule-templates/${id}`, {
        endpointGroup: 'admin',
      }),
    );
  }

  publishSchedule(semesterId: string): Promise<PublishScheduleResultDto> {
    return firstValueFrom(
      this.api.post<{ semesterId: string }, PublishScheduleResultDto>(
        '/admin/schedule/publish',
        { semesterId },
        { endpointGroup: 'admin' },
      ),
    );
  }

  getRequests(
    status?: string,
  ): Promise<{ swapRequests: SwapRequestDto[]; leaveRequests: LeaveRequestDto[] }> {
    return firstValueFrom(
      this.api.get<{ swapRequests: SwapRequestDto[]; leaveRequests: LeaveRequestDto[] }>(
        '/admin/requests',
        { endpointGroup: 'admin', params: status ? { status } : undefined },
      ),
    );
  }

  decideRequest(id: string, dto: DecideRequestDto): Promise<SwapRequestDto | LeaveRequestDto> {
    return firstValueFrom(
      this.api.patch<DecideRequestDto, SwapRequestDto | LeaveRequestDto>(
        `/requests/${id}/decision`,
        dto,
        { endpointGroup: 'admin' },
      ),
    );
  }

  getSyncBatches(): Promise<{ batches: SyncBatchDto[] }> {
    return firstValueFrom(
      this.api.get<{ batches: SyncBatchDto[] }>('/admin/sync-batches', { endpointGroup: 'audit' }),
    );
  }

  getDiscrepancies(): Promise<{ discrepancies: DiscrepancyDto[] }> {
    return firstValueFrom(
      this.api.get<{ discrepancies: DiscrepancyDto[] }>('/admin/discrepancies', {
        endpointGroup: 'audit',
      }),
    );
  }

  resolveDiscrepancy(id: string, dto: ResolveDiscrepancyDto): Promise<DiscrepancyDto> {
    return firstValueFrom(
      this.api.patch<ResolveDiscrepancyDto, DiscrepancyDto>(
        `/admin/discrepancies/${id}/resolve`,
        dto,
        { endpointGroup: 'audit' },
      ),
    );
  }

  getAnalyticsFreshness(): Promise<WarehouseFreshnessDto> {
    return firstValueFrom(
      this.api.get<WarehouseFreshnessDto>('/admin/analytics/freshness', { endpointGroup: 'audit' }),
    );
  }

  getAnalyticsCompliance(semesterId?: string): Promise<WarehouseComplianceResponseDto> {
    return firstValueFrom(
      this.api.get<WarehouseComplianceResponseDto>('/admin/analytics/compliance', {
        endpointGroup: 'audit',
        params: semesterId ? { semester: semesterId } : undefined,
      }),
    );
  }

  getAnalyticsSections(opts?: {
    from?: string;
    to?: string;
    grain?: AnalyticsTimeGrain;
  }): Promise<WarehouseSectionsResponseDto> {
    const params: Record<string, string> = {};
    if (opts?.from) params['from'] = opts.from;
    if (opts?.to) params['to'] = opts.to;
    if (opts?.grain) params['grain'] = opts.grain;
    return firstValueFrom(
      this.api.get<WarehouseSectionsResponseDto>('/admin/analytics/sections', {
        endpointGroup: 'audit',
        params: Object.keys(params).length > 0 ? params : undefined,
      }),
    );
  }

  getAnalyticsRequestFunnel(semesterId?: string): Promise<WarehouseRequestFunnelResponseDto> {
    return firstValueFrom(
      this.api.get<WarehouseRequestFunnelResponseDto>('/admin/analytics/requests-funnel', {
        endpointGroup: 'audit',
        params: semesterId ? { semester: semesterId } : undefined,
      }),
    );
  }

  getAnalyticsVisitorTraffic(sectionId?: string): Promise<WarehouseVisitorTrafficResponseDto> {
    return firstValueFrom(
      this.api.get<WarehouseVisitorTrafficResponseDto>('/admin/analytics/visitor-traffic', {
        endpointGroup: 'audit',
        params: sectionId ? { sectionId } : undefined,
      }),
    );
  }

  getAnalyticsAttendanceIntegrity(opts?: {
    from?: string;
    to?: string;
  }): Promise<WarehouseAttendanceIntegrityResponseDto> {
    const params: Record<string, string> = {};
    if (opts?.from) params['from'] = opts.from;
    if (opts?.to) params['to'] = opts.to;
    return firstValueFrom(
      this.api.get<WarehouseAttendanceIntegrityResponseDto>(
        '/admin/analytics/attendance-integrity',
        {
          endpointGroup: 'audit',
          params: Object.keys(params).length > 0 ? params : undefined,
        },
      ),
    );
  }

  getDatabaseHealth(): Promise<DualDatabaseHealthDto> {
    return firstValueFrom(
      this.api.get<DualDatabaseHealthDto>('/admin/database/health', { endpointGroup: 'admin' }),
    );
  }

  togglePrimaryDatabase(disabled: boolean): Promise<DualDatabaseHealthDto> {
    return firstValueFrom(
      this.api.post<{ disabled: boolean }, DualDatabaseHealthDto>(
        '/admin/database/simulate-primary',
        { disabled },
        { endpointGroup: 'admin' },
      ),
    );
  }

  triggerDatabaseFailover(target?: 'primary' | 'backup'): Promise<DualDatabaseHealthDto> {
    return firstValueFrom(
      this.api.post<{ target?: 'primary' | 'backup' }, DualDatabaseHealthDto>(
        '/admin/database/failover',
        target ? { target } : {},
        { endpointGroup: 'admin' },
      ),
    );
  }

  getAvailableDates(): Promise<{ dates: AvailableShiftDateDto[] }> {
    return firstValueFrom(
      this.api.get<{ dates: AvailableShiftDateDto[] }>('/available-dates', { endpointGroup: 'roster' }),
    );
  }

  createAvailableDate(dto: CreateAvailableShiftDateDto): Promise<{ date: AvailableShiftDateDto }> {
    return firstValueFrom(
      this.api.post<CreateAvailableShiftDateDto, { date: AvailableShiftDateDto }>(
        '/available-dates',
        dto,
        { endpointGroup: 'roster' },
      ),
    );
  }

  updateAvailableDate(
    id: string,
    dto: UpdateAvailableShiftDateDto,
  ): Promise<{ date: AvailableShiftDateDto }> {
    return firstValueFrom(
      this.api.patch<UpdateAvailableShiftDateDto, { date: AvailableShiftDateDto }>(
        `/available-dates/${id}`,
        dto,
        { endpointGroup: 'roster' },
      ),
    );
  }

  deleteAvailableDate(id: string): Promise<{ deleted: boolean }> {
    return firstValueFrom(
      this.api.delete<{ deleted: boolean }>(`/available-dates/${id}`, { endpointGroup: 'roster' }),
    );
  }

  getShiftApplications(status?: string): Promise<{ applications: ShiftApplicationDto[] }> {
    return firstValueFrom(
      this.api.get<{ applications: ShiftApplicationDto[] }>('/shift-applications', {
        endpointGroup: 'roster',
        params: status ? { status } : undefined,
      }),
    );
  }

  decideShiftApplication(
    id: string,
    dto: DecideShiftApplicationDto,
  ): Promise<{ application: ShiftApplicationDto; createdShift: ShiftDto | null }> {
    return firstValueFrom(
      this.api.post<
        DecideShiftApplicationDto,
        { application: ShiftApplicationDto; createdShift: ShiftDto | null }
      >(`/shift-applications/${id}/decide`, dto, { endpointGroup: 'roster' }),
    );
  }

  getMessages(): Promise<{
    contacts: Array<{ id: string; name: string; role: string; universityId: string }>;
    messages: Array<{ id: string; from: string; to: string; text: string; createdAt: string }>;
  }> {
    return firstValueFrom(
      this.api.get<{
        contacts: Array<{ id: string; name: string; role: string; universityId: string }>;
        messages: Array<{ id: string; from: string; to: string; text: string; createdAt: string }>;
      }>('/messages', { endpointGroup: 'identity' }),
    );
  }

  sendMessage(
    to: string,
    text: string,
  ): Promise<{ message: { id: string; from: string; to: string; text: string; createdAt: string } }> {
    return firstValueFrom(
      this.api.post<
        { to: string; text: string },
        { message: { id: string; from: string; to: string; text: string; createdAt: string } }
      >('/messages', { to, text }, { endpointGroup: 'identity' }),
    );
  }
}
