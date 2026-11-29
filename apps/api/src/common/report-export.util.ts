import type { ComplianceReportDto } from '@vits/shared-types';

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function escapePdfText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export function generateComplianceCsv(report: ComplianceReportDto): string {
  const header = [
    'semester_id',
    'semester_name',
    'generated_at',
    'section_id',
    'section_name',
    'active_students',
    'rendered_hours',
    'target_hours',
    'completion_pct',
    'open_discrepancies',
  ].join(',');

  const rows = report.sections.map((sec) =>
    [
      escapeCsvCell(report.semesterId),
      escapeCsvCell(report.semesterName),
      escapeCsvCell(report.generatedAt),
      escapeCsvCell(sec.sectionId),
      escapeCsvCell(sec.sectionName),
      escapeCsvCell(sec.activeStudents),
      escapeCsvCell(sec.renderedHours),
      escapeCsvCell(sec.targetHours),
      escapeCsvCell(sec.completionPct),
      escapeCsvCell(sec.openDiscrepancies),
    ].join(','),
  );

  return [header, ...rows].join('\n');
}

export function generateCompliancePdf(report: ComplianceReportDto): Buffer {
  const lines = [
    `VITS Library Duty Compliance Report`,
    `Semester: ${report.semesterName} (${report.semesterId})`,
    `Generated: ${report.generatedAt}`,
    `Total Students: ${report.totalStudents} | Total Rendered: ${report.totalRenderedHours}h | Avg Completion: ${report.averageCompletionPct}%`,
    `Pending Requests: ${report.pendingRequestsCount} | Open Discrepancies: ${report.openDiscrepanciesCount}`,
    `----------------------------------------------------------------`,
    ...report.sections.map(
      (s) =>
        `${s.sectionName} | Students: ${s.activeStudents} | Hours: ${s.renderedHours}/${s.targetHours}h (${s.completionPct}%) | Open Disc: ${s.openDiscrepancies}`,
    ),
  ];

  const textOps = lines
    .map((line, idx) => {
      const y = 760 - idx * 18;
      return `BT /F1 11 Tf 40 ${y} Td (${escapePdfText(line)}) Tj ET`;
    })
    .join('\n');

  const streamContent = `${textOps}\n`;
  const objs: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objs.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'utf8');
}
