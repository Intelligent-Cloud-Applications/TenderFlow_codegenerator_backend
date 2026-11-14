export const ISSUE_TYPES = ['work_order', 'requisition', 'manual'] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];

export function normalizeIssueType(value: unknown): IssueType | '' {
  const key = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (key === 'work_order' || key === 'workorder' || key === 'wo') return 'work_order';
  if (key === 'requisition' || key === 'req') return 'requisition';
  if (key === 'manual') return 'manual';
  return '';
}

export function inferIssueType(record: Record<string, unknown>): IssueType {
  const explicit = normalizeIssueType(record.issue_type ?? record.issueType);
  if (explicit) return explicit;
  const requisition = String(record.requisition_id ?? record.requisition_no ?? record.requisition_number ?? '').trim();
  if (requisition) return 'requisition';
  const workOrder = String(record.work_order_number ?? record.workOrderNumber ?? '').trim();
  if (workOrder) return 'work_order';
  return 'manual';
}

export function validateIssueTypeFields(record: Record<string, unknown>): string | null {
  const issueType = inferIssueType(record);
  if (issueType === 'manual') {
    if (!String(record.purpose ?? record.Purpose ?? record.issue_purpose ?? '').trim()) {
      return 'Purpose is required for a manual issue.';
    }
    if (!String(record.issued_to ?? record.issuedTo ?? '').trim()) return 'Issued To is required for a manual issue.';
    if (!String(record.authorised_by ?? record.authorisedBy ?? record.authorized_by ?? '').trim()) {
      return 'Authorised By is required for a manual issue.';
    }
  }
  const driverContact = String(record.driver_contact ?? record.driverContact ?? '').trim();
  if (driverContact && !/^\d{10}$/.test(driverContact)) {
    return 'Driver contact number must be 10 digits.';
  }
  return null;
}

export function callerRole(event: {
  queryStringParameters?: Record<string, string | undefined> | null;
  requestContext?: { authorizer?: Record<string, unknown> };
  body?: string | null;
}): string {
  const query = event.queryStringParameters ?? {};
  const authorizer = event.requestContext?.authorizer ?? {};
  const claims = (authorizer.claims as Record<string, unknown> | undefined) ?? authorizer;
  let bodyRole = '';
  if (event.body) {
    try {
      const parsed = JSON.parse(event.body) as Record<string, unknown>;
      bodyRole = String(parsed.action_role ?? parsed.user_role ?? parsed.role ?? '');
    } catch {
      bodyRole = '';
    }
  }
  return String(
    query.role
    ?? query.action_role
    ?? bodyRole
    ?? claims['custom:role']
    ?? claims.role
    ?? '',
  )
    .trim()
    .toLowerCase();
}

export function isSuperAdminRole(role: string): boolean {
  return role.replace(/[\s_-]+/g, '') === 'superadmin';
}
