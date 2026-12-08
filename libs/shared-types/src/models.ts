import type { ApiErrorCode } from './errors';

export type UserRole = 'student' | 'oic' | 'admin';

export const ALLOWED_DEPARTMENTS = [
  'PLV CEIT Library Administration',
  'BS Information Technology',
  'BS Electrical Engineering',
  'BS Civil Engineering',
] as const;

export type AllowedDepartment = (typeof ALLOWED_DEPARTMENTS)[number];

export type EndpointGroup =
  | 'health'
  | 'identity'
  | 'roster'
  | 'tasks'
  | 'requests'
  | 'visitors'
  | 'admin'
  | 'audit';

export interface EnvironmentConfig {
  production: boolean;
  clientId: 'mobile' | 'admin';
  apiBaseUrl: string;
  requestTimeoutMs: number;
  libraryTimezone: string;
  useMockApi: boolean;
  mockEndpoints: Record<EndpointGroup, boolean>;
  enableDevPanel: boolean;
}

export interface PaginatedDto<T> {
  items: T[];
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}

export interface HealthStatusDto {
  status: 'ok';
  serverTime: string;
}

export interface UserProfileDto {
  id: string;
  universityId: string;
  email: string;
  fullName: string;
  role: UserRole;
  department: string;
  active: boolean;
  sectionIds: string[];
  sectionNames: string[];
  renderedMinutes?: number;
}

export interface LoginRequestDto {
  email: string;
  password: string;
  deviceId?: string;
  deviceName?: string;
}

export interface RefreshRequestDto {
  refreshToken: string;
  deviceId?: string;
}

export interface LogoutRequestDto {
  refreshToken?: string;
}

export interface AuthTokensResponseDto {
  accessToken: string;
  refreshToken: string;
  expiresInSec: number;
  user: UserProfileDto;
}

export interface TrustPublicKeyDto {
  kid: string;
  alg: 'Ed25519';
  publicKey: string;
  status: 'active' | 'verify_only';
  validFrom: string;
  validUntil: string | null;
}

export interface DutyCertificateDto {
  id: string;
  oicId: string;
  oicName: string;
  sectionId: string;
  sectionName: string;
  shiftId: string;
  oicDevicePubkey: string;
  validFrom: string;
  validTo: string;
  kid: string;
  signature: string;
}

export interface IssueDutyCertRequestDto {
  shiftId: string;
  sectionId: string;
  deviceId: string;
  oicDevicePubkey: string;
}

export interface StudentPassCertificateDto {
  id: string;
  studentId: string;
  studentName: string;
  universityId: string;
  studentDevicePubkey: string;
  validFrom: string;
  validTo: string;
  kid: string;
  signature: string;
}

export interface IssueStudentPassCertRequestDto {
  deviceId: string;
  studentDevicePubkey: string;
}

export interface StudentQrPayloadDto {
  version: 1;
  cert: StudentPassCertificateDto;
  ts: number;
  nonce: string;
  sig: string;
}

export interface OicAttendanceReceiptDto {
  version: 1;
  oicCert: DutyCertificateDto;
  studentQr: StudentQrPayloadDto;
  action: 'IN' | 'OUT';
  oicTs: number;
  oicMonoMs: number;
  bootId: string;
  oicSig: string;
}

export interface RotatingQrPayloadDto {
  version: 1;
  cert: DutyCertificateDto;
  ts: number;
  nonce: string;
  sig: string;
}

export type ShiftStatus =
  | 'scheduled'
  | 'in_progress'
  | 'completed'
  | 'missed'
  | 'excused'
  | 'swapped'
  | 'cancelled';

export interface AttendanceSummaryDto {
  checkInAt: string | null;
  checkOutAt: string | null;
  verificationStatus: 'none' | 'verified' | 'flagged' | 'pending_sync';
}

export interface ShiftDto {
  id: string;
  semesterId: string;
  sectionId: string;
  sectionCode: string;
  sectionName: string;
  location: string;
  userId: string;
  userFullName: string;
  oicName: string;
  shiftDate: string;
  startsAt: string;
  endsAt: string;
  durationMinutes: number;
  roleInShift: 'student' | 'oic';
  status: ShiftStatus;
  attendance: AttendanceSummaryDto;
  signedOffBy: string | null;
  signedOffAt: string | null;
  signoffRemarks: string | null;
  version: number;
}

export interface HoursSummaryDto {
  semesterId: string;
  semesterName: string;
  renderedMinutes: number;
  weeklyRenderedMinutes: number;
  approvedLeaveMinutes: number;
  pendingMinutes: number;
  semesterCapMinutes: number;
  weeklyCapMinutes: number;
}

export interface RosterShiftWithAttendanceDto extends ShiftDto {
  universityId: string;
  tasksCompleted: number;
  tasksTotal: number;
}

export interface SectionRosterDto {
  date: string;
  sectionId: string;
  sectionName: string;
  shifts: RosterShiftWithAttendanceDto[];
}

export type TaskCategory = 'shelving' | 'circulation' | 'inventory' | 'desk_support';
export type TaskStatus = 'todo' | 'in_progress' | 'done' | 'verified';

export interface TaskDto {
  id: string;
  shiftId: string;
  sectionId: string;
  sectionName: string;
  category: TaskCategory;
  assignedToUserId: string | null;
  assignedToName: string | null;
  createdByUserId: string;
  createdByName: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  completedAt: string | null;
  version: number;
}

export interface CreateTaskDto {
  id?: string;
  shiftId: string;
  category: TaskCategory;
  assignedToUserId?: string;
  title: string;
  description?: string;
}

export interface UpdateTaskStatusDto {
  status: TaskStatus;
  note?: string;
}

export interface SignoffShiftDto {
  remarks?: string;
}

export type RequestKind = 'swap' | 'leave';
export type RequestStatus =
  | 'draft'
  | 'pending_endorsement'
  | 'endorsed'
  | 'approved'
  | 'rejected'
  | 'cancelled';

export type LeaveType = 'sick' | 'academic' | 'emergency' | 'official';

export interface RequestEventDto {
  id: string;
  actorName: string;
  actorRole: UserRole;
  fromStatus: RequestStatus | null;
  toStatus: RequestStatus;
  remarks: string | null;
  createdAt: string;
}

export interface AttachmentMetaDto {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

export interface SwapRequestDto {
  id: string;
  kind: 'swap';
  semesterId: string;
  sectionId: string;
  sectionName: string;
  requesterUserId: string;
  requesterName: string;
  requesterShiftId: string;
  requesterShiftLabel: string;
  targetUserId: string;
  targetUserName: string;
  targetShiftId: string | null;
  targetShiftLabel: string | null;
  reason: string;
  status: RequestStatus;
  endorsedBy: string | null;
  endorsedAt: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionRemarks: string | null;
  createdAt: string;
  events: RequestEventDto[];
  version: number;
}

export interface LeaveRequestDto {
  id: string;
  kind: 'leave';
  semesterId: string;
  sectionId: string;
  sectionName: string;
  requesterUserId: string;
  requesterName: string;
  shiftId: string;
  shiftLabel: string;
  leaveType: LeaveType;
  reason: string;
  attachments: AttachmentMetaDto[];
  status: RequestStatus;
  endorsedBy: string | null;
  endorsedAt: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionRemarks: string | null;
  createdAt: string;
  events: RequestEventDto[];
  version: number;
}

export interface CreateSwapRequestDto {
  id?: string;
  requesterShiftId: string;
  targetUserId: string;
  targetShiftId?: string;
  reason: string;
  submitNow: boolean;
}

export interface CreateLeaveRequestDto {
  id?: string;
  shiftId: string;
  leaveType: LeaveType;
  reason: string;
  attachments?: AttachmentMetaDto[];
  submitNow: boolean;
}

export interface CancelRequestDto {
  requestKind: RequestKind;
  reason?: string;
}

export interface EndorseRequestDto {
  requestKind: RequestKind;
  action: 'endorse' | 'reject';
  remarks?: string;
}

export type VisitorAffiliation =
  | 'university_student'
  | 'faculty_staff'
  | 'alumni'
  | 'external_guest';

export interface SoftDeleteAuditMeta {
  deletedAt: string | null;
  deletedByUserId: string | null;
  deletedByName: string | null;
  deleteReason: string | null;
}

export interface VisitorLogDto extends SoftDeleteAuditMeta {
  id: string;
  sectionId: string;
  sectionName: string;
  recordedByUserId: string;
  recordedByName: string;
  visitorName: string;
  visitorIdNumber: string | null;
  affiliation: VisitorAffiliation;
  collegeOrOrg: string | null;
  purpose: string;
  logDate: string;
  checkedInAt: string;
  checkedOutAt: string | null;
  notes: string | null;
  version: number;
}

export interface CreateVisitorLogDto {
  id?: string;
  sectionId: string;
  visitorName: string;
  visitorIdNumber?: string;
  affiliation: VisitorAffiliation;
  collegeOrOrg?: string;
  purpose: string;
  notes?: string;
}

export interface CheckoutVisitorDto {
  checkedOutAt?: string;
  notes?: string;
}

export type BaggageStatus = 'deposited' | 'returned' | 'unclaimed_flagged';

export interface BaggageRecordDto extends SoftDeleteAuditMeta {
  id: string;
  sectionId: string;
  sectionName: string;
  visitorLogId: string | null;
  ownerName: string;
  ownerIdNumber: string;
  lockerOrClaimTag: string;
  itemDescription: string | null;
  status: BaggageStatus;
  logDate: string;
  depositedAt: string;
  receivedByName: string;
  returnedAt: string | null;
  notes: string | null;
  version: number;
}

export interface CreateBaggageDto {
  id?: string;
  sectionId: string;
  ownerName: string;
  ownerIdNumber: string;
  lockerOrClaimTag: string;
  itemDescription?: string;
  notes?: string;
}

export interface ReturnBaggageDto {
  returnedAt?: string;
  notes?: string;
}

export type PaperType =
  | 'thesis'
  | 'dissertation'
  | 'capstone'
  | 'journal_issue'
  | 'archival_paper'
  | 'other';

export type PaperLoanStatus = 'borrowed' | 'returned' | 'overdue_in_room';

export interface PaperLoanDto extends SoftDeleteAuditMeta {
  id: string;
  sectionId: string;
  sectionName: string;
  paperCode: string;
  paperTitle: string;
  paperAuthors: string | null;
  paperType: PaperType;
  borrowerName: string;
  borrowerIdNumber: string;
  borrowerDepartment: string | null;
  collateralIdType: string | null;
  status: PaperLoanStatus;
  logDate: string;
  borrowedAt: string;
  issuedByName: string;
  returnedAt: string | null;
  returnConditionNotes: string | null;
  version: number;
}

export interface CreatePaperLoanDto {
  id?: string;
  sectionId: string;
  paperCode: string;
  paperTitle: string;
  paperAuthors?: string;
  paperType: PaperType;
  borrowerName: string;
  borrowerIdNumber: string;
  borrowerDepartment?: string;
  collateralIdType?: string;
}

export interface ReturnPaperLoanDto {
  returnedAt?: string;
  returnConditionNotes?: string;
}

export interface SoftDeleteEntryDto {
  reason: string;
}

export interface VisitorLogSummaryDto {
  date: string;
  sectionId: string;
  visitorsTotal: number;
  visitorsCurrentlyInside: number;
  baggageDepositedActive: number;
  baggageReturned: number;
  papersBorrowedActive: number;
  papersReturned: number;
}

export type SyncOpType =
  | 'attendance.scan'
  | 'task.create'
  | 'task.update_status'
  | 'shift.signoff'
  | 'swap_request.submit'
  | 'leave_request.submit'
  | 'request.cancel'
  | 'request.endorse'
  | 'visitor.checkin'
  | 'visitor.checkout'
  | 'visitor.update'
  | 'visitor.remove'
  | 'baggage.deposit'
  | 'baggage.return'
  | 'baggage.update'
  | 'baggage.remove'
  | 'paper_loan.borrow'
  | 'paper_loan.return'
  | 'paper_loan.update'
  | 'paper_loan.remove';

export type OutboxStatus = 'pending' | 'sending' | 'failed' | 'done';

export interface OutboxEntry {
  opId: string;
  entityType: 'shift' | 'task' | 'request' | 'visitor' | 'baggage' | 'paper_loan';
  entityId: string;
  type: SyncOpType;
  label: string;
  payload: Record<string, unknown>;
  createdWallTs: string;
  createdMonoMs: number;
  bootId: string;
  status: OutboxStatus;
  permanentFailure: boolean;
  attempts: number;
  lastError: string | null;
}

export interface SyncMeta {
  pendingSync: boolean;
  syncFailed: boolean;
  syncError: string | null;
  outboxOpId: string | null;
}

export type WithSyncMeta<T> = T & {
  syncMeta: SyncMeta;
};

export interface SyncPushOpDto {
  opId: string;
  type: SyncOpType;
  entityId: string;
  payload: Record<string, unknown>;
  createdWallTs: string;
  createdMonoMs: number;
  bootId: string;
}

export interface SyncPushRequestDto {
  batchId: string;
  deviceId: string;
  clientSentWallTs: string;
  clientSentMonoMs: number;
  bootId: string;
  ops: SyncPushOpDto[];
}

export interface SyncOpResultDto {
  opId: string;
  status: 'applied' | 'duplicate' | 'rejected';
  code?: ApiErrorCode;
  reason?: string;
}

export interface SyncPushResponseDto {
  batchId: string;
  serverTime: string;
  results: SyncOpResultDto[];
}

export interface SyncPullChangeDto {
  changeSeq: number;
  table:
    | 'profile'
    | 'shifts'
    | 'tasks'
    | 'hours_summary'
    | 'swap_requests'
    | 'leave_requests'
    | 'visitors'
    | 'baggage'
    | 'paper_loans';
  id: string;
  op: 'upsert' | 'delete';
  data: Record<string, unknown>;
  version: number;
}

export interface UploadAttachmentRequestDto {
  fileName: string;
  mimeType: string;
  contentBase64: string;
}

export interface AuditLogEntryDto {
  id: string;
  actorUserId: string;
  actorName: string;
  action: string;
  entityType: string;
  entityId: string;
  details: string;
  createdAt: string;
}

export interface ComplianceExportResponseDto {
  fileName: string;
  mimeType: 'text/csv' | 'application/pdf';
  sizeBytes: number;
  storageId: string;
  downloadUrl: string;
  contentBase64: string;
}

export interface SyncPullResponseDto {
  changes: SyncPullChangeDto[];
  nextCursor: number;
  hasMore: boolean;
  serverTime: string;
}

export interface ShiftSignoffRequestDto {
  remarks?: string;
}

export function getLibraryDateString(
  date: Date = new Date(),
  timeZone = 'Asia/Manila',
): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

// ===== Modules 6 & 7: Admin Portal & Audit DTOs =====

export interface CreateUserDto {
  universityId: string;
  email: string;
  fullName: string;
  role: UserRole;
  department: string;
  sectionIds?: string[];
  password?: string;
}

export interface CreateUserResponseDto extends UserProfileDto {
  generatedPassword?: string;
}

export interface UpdateUserDto {
  universityId?: string;
  email?: string;
  fullName?: string;
  role?: UserRole;
  department?: string;
  active?: boolean;
  sectionIds?: string[];
  resetPassword?: boolean;
  newPassword?: string;
  renderedMinutes?: number;
}

export interface CsvImportRowDto {
  rowNumber: number;
  universityId: string;
  email: string;
  fullName: string;
  role: string;
  department: string;
  errors: string[];
}

export interface GeneratedCredentialDto {
  userId: string;
  universityId: string;
  email: string;
  fullName: string;
  role: UserRole;
  generatedPassword: string;
}

export interface BulkCsvImportResultDto {
  importedCount: number;
  skippedCount: number;
  createdUsers: UserProfileDto[];
  rowErrors: Array<{ rowNumber: number; error: string }>;
  credentials?: GeneratedCredentialDto[];
}

export interface DatabaseTargetStatusDto {
  configured: boolean;
  reachable: boolean;
  latencyMs: number | null;
  error?: string;
}

export interface DualDatabaseHealthDto {
  mode: 'postgres' | 'in-memory';
  activeDb: 'primary' | 'backup';
  autoFailover: boolean;
  primarySimulatedDown?: boolean;
  primary: DatabaseTargetStatusDto;
  backup: DatabaseTargetStatusDto;
}

export interface SemesterDto {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  isActive: boolean;
  publishedShiftsCount: number;
}

export interface CreateSemesterDto {
  name: string;
  startDate: string;
  endDate: string;
  isActive?: boolean;
}

export interface SectionDto {
  id: string;
  code: string;
  name: string;
  location: string;
  oicUserId: string | null;
  oicName: string | null;
  memberCount: number;
  active: boolean;
}

export interface CreateSectionDto {
  code: string;
  name: string;
  location: string;
  oicUserId?: string | null;
}

export type DayOfWeek = 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri' | 'Sat' | 'Sun';

export interface ScheduleTemplateDto {
  id: string;
  semesterId: string;
  sectionId: string;
  sectionName: string;
  dayOfWeek: DayOfWeek;
  startTime: string;
  endTime: string;
  slotsRequired: number;
  assignedStudentNames: string[];
}

export interface CreateScheduleTemplateDto {
  semesterId: string;
  sectionId: string;
  dayOfWeek: DayOfWeek;
  startTime: string;
  endTime: string;
  slotsRequired: number;
}

export interface PublishScheduleResultDto {
  semesterId: string;
  generatedShiftsCount: number;
  publishedAt: string;
}

export interface HourCapDto {
  semesterId: string;
  weeklyMaxHours: number;
  semesterRequiredHours: number;
  semesterMaxHours: number;
  updatedAt: string;
}

export interface DecideRequestDto {
  requestKind: 'swap' | 'leave';
  decision: 'approved' | 'rejected';
  remarks?: string;
}

export interface SyncBatchOpSummaryDto {
  opId: string;
  type: SyncOpType;
  status: 'applied' | 'duplicate' | 'rejected';
  reason: string | null;
}

export interface SyncBatchDto {
  id: string;
  deviceId: string;
  userId: string;
  userName: string;
  userRole: UserRole;
  receivedAt: string;
  appliedCount: number;
  duplicateCount: number;
  rejectedCount: number;
  ops: SyncBatchOpSummaryDto[];
}

export type DiscrepancyType =
  | 'clock_drift'
  | 'unrostered_scan'
  | 'invalid_signature'
  | 'missing_timeout'
  | 'self_action';

export interface DiscrepancyDto {
  id: string;
  type: DiscrepancyType;
  severity: 'low' | 'medium' | 'high';
  studentName: string;
  oicName: string;
  sectionName: string;
  occurredAt: string;
  summary: string;
  status: 'open' | 'resolved';
  resolutionNotes: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
}

export interface ResolveDiscrepancyDto {
  resolutionNotes: string;
}

export interface ComplianceSectionRowDto {
  sectionId: string;
  sectionName: string;
  activeStudents: number;
  renderedHours: number;
  targetHours: number;
  completionPct: number;
  openDiscrepancies: number;
}

export interface ComplianceReportDto {
  semesterId: string;
  semesterName: string;
  generatedAt: string;
  totalStudents: number;
  totalRenderedHours: number;
  averageCompletionPct: number;
  pendingRequestsCount: number;
  openDiscrepanciesCount: number;
  attendanceBreakdown: {
    verified: number;
    pending: number;
    missed: number;
    flagged: number;
  };
  sections: ComplianceSectionRowDto[];
}

// =============================================================================
// OLAP Data Warehouse Analytics DTOs (Phase 2)
// =============================================================================

export interface WarehouseFreshnessDto {
  configured: boolean;
  warehouseTarget: 'primary' | 'backup';
  lastRunId: string | null;
  lastRunStatus: 'running' | 'success' | 'failed' | 'failed_quality' | null;
  lastRunFinishedAt: string | null;
  ageHours: number | null;
  isStale: boolean;
  latestError: string | null;
}

export interface WarehouseComplianceRowDto {
  semesterId: string;
  semesterName: string;
  userId: string;
  universityId: string;
  fullName: string;
  department: string;
  requiredHours: number;
  renderedHours: number;
  completionPct: number;
  totalShifts: number;
  missedShifts: number;
  signedOffShifts: number;
}

export interface WarehouseComplianceResponseDto {
  configured: boolean;
  semesterId: string | null;
  students: WarehouseComplianceRowDto[];
}

export type AnalyticsTimeGrain = 'day' | 'week' | 'month';

export interface WarehouseSectionTrendRowDto {
  period: string;
  sectionId: string;
  sectionName: string;
  totalShifts: number;
  renderedHours: number;
  verifiedShifts: number;
  flaggedShifts: number;
  missedShifts: number;
  openDiscrepancies: number;
  totalDiscrepancies: number;
}

export interface WarehouseSectionsResponseDto {
  configured: boolean;
  grain: AnalyticsTimeGrain;
  rows: WarehouseSectionTrendRowDto[];
}

export interface WarehouseRequestFunnelRowDto {
  semesterId: string;
  semesterName: string;
  requestKind: 'swap' | 'leave';
  status: RequestStatus;
  requestCount: number;
  medianEndorseMinutes: number | null;
  medianDecideMinutes: number | null;
}

export interface WarehouseRequestFunnelResponseDto {
  configured: boolean;
  semesterId: string | null;
  rows: WarehouseRequestFunnelRowDto[];
}

export interface WarehouseVisitorTrafficRowDto {
  sectionId: string;
  sectionName: string;
  activityType: 'visitor' | 'baggage' | 'paper_loan';
  dayOfWeek: number;
  eventHour: number;
  entryCount: number;
  avgDurationMinutes: number | null;
}

export interface WarehouseVisitorTrafficResponseDto {
  configured: boolean;
  rows: WarehouseVisitorTrafficRowDto[];
}

export interface WarehouseAttendanceIntegrityRowDto {
  dateKey: number;
  fullDate: string;
  oicLabel: string;
  type: DiscrepancyType;
  severity: 'low' | 'medium' | 'high';
  totalCount: number;
  openCount: number;
  resolvedCount: number;
  avgResolveMinutes: number | null;
}

export interface WarehouseAttendanceIntegrityResponseDto {
  configured: boolean;
  rows: WarehouseAttendanceIntegrityRowDto[];
}

export interface InAppNotificationDto {
  id: string;
  userId: string;
  title: string;
  body: string;
  data?: Record<string, string>;
  readAt: string | null;
  createdAt: string;
}

export interface InAppNotificationsResponseDto {
  notifications: InAppNotificationDto[];
  unreadCount: number;
}

export type AvailableShiftDateStatus = 'open' | 'closed';
export type ShiftApplicationStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface AvailableShiftDateDto {
  id: string;
  semesterId: string;
  sectionId: string;
  sectionName: string;
  shiftDate: string; // YYYY-MM-DD
  startTime: string; // HH:mm
  endTime: string;   // HH:mm
  slotsTotal: number;
  slotsTaken: number;
  pendingCount: number;
  status: AvailableShiftDateStatus;
  notes: string | null;
  createdByUserId: string;
  createdByName: string;
  createdAt: string;
  myApplicationId?: string | null;
  myApplicationStatus?: ShiftApplicationStatus | null;
}

export interface CreateAvailableShiftDateDto {
  semesterId?: string;
  sectionId?: string;
  shiftDate: string;
  startTime?: string;
  endTime?: string;
  slotsTotal?: number;
  notes?: string;
}

export interface UpdateAvailableShiftDateDto {
  status?: AvailableShiftDateStatus;
  slotsTotal?: number;
  endTime?: string;
  notes?: string | null;
}

export interface ShiftApplicationDto {
  id: string;
  availableDateId: string;
  semesterId: string;
  sectionId: string;
  sectionName: string;
  shiftDate: string;
  startTime: string;
  endTime: string;
  studentUserId: string;
  studentName: string;
  studentUniversityId: string;
  notes: string | null;
  status: ShiftApplicationStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionRemarks: string | null;
  shiftId: string | null;
  createdAt: string;
}

export interface CreateShiftApplicationDto {
  availableDateId: string;
  notes?: string;
}

export interface DecideShiftApplicationDto {
  action: 'approve' | 'reject';
  remarks?: string;
}
