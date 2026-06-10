export const WORK_ORDER_STATUSES = [
  'pending',
  'verified',
  'inProgress',
  'notStarted',
  'completed',
  'boqPending',
  'draft',
] as const;

export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number];

function statusKey(value: string): string {
  return String(value || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

const STATUS_ALIASES: Record<string, WorkOrderStatus> = {
  pending: 'pending',
  verified: 'verified',
  completed: 'completed',
  boqpending: 'boqPending',
  draft: 'draft',
  inprogress: 'inProgress',
  notstarted: 'notStarted',
};

export function normalizeWorkOrderStatus(value: unknown): WorkOrderStatus | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  if (WORK_ORDER_STATUSES.includes(raw as WorkOrderStatus)) return raw as WorkOrderStatus;
  return STATUS_ALIASES[statusKey(raw)] ?? null;
}

export function workOrderStatusErrorMessage(): string {
  return `status must be one of: ${WORK_ORDER_STATUSES.join(', ')}`;
}
