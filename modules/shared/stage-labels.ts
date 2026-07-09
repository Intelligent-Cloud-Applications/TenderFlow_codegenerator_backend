export function stageLabelKey(value: string): string {
  return String(value || '').trim().toLowerCase();
}

export function equalsStageLabel(a: string, b: string): boolean {
  return stageLabelKey(a) === stageLabelKey(b);
}

/** Match division labels exactly or when one contains the other (e.g. Bhawanipatna vs OLIC BHAWANIPATNA). */
export function divisionsMatch(a: string, b: string): boolean {
  if (equalsStageLabel(a, b)) return true;
  const keyA = stageLabelKey(a);
  const keyB = stageLabelKey(b);
  if (!keyA || !keyB) return false;
  return keyA.includes(keyB) || keyB.includes(keyA);
}

export function pickCanonicalStageLabel(labels: Iterable<string>): string {
  const counts = new Map<string, number>();
  for (const label of labels) {
    const trimmed = String(label || '').trim();
    if (!trimmed) continue;
    counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
  }
  if (counts.size === 0) return '';

  const labelScore = (label: string): number => {
    if (label === label.toUpperCase()) return 100;
    if (label[0] === label[0]?.toUpperCase()) return 50;
    return 0;
  };

  return Array.from(counts.entries())
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      const scoreDiff = labelScore(b[0]) - labelScore(a[0]);
      if (scoreDiff !== 0) return scoreDiff;
      return a[0].localeCompare(b[0]);
    })[0][0];
}

export function resolveWorkOrderDepartment(wo: Record<string, unknown>): string {
  return String(wo.deptName ?? wo.department_name ?? wo.department ?? '').trim();
}

export function resolveWorkOrderDivision(wo: Record<string, unknown>): string {
  const division = String(wo.division ?? wo.division_name ?? wo.divisionName ?? '').trim();
  return division || 'Unknown Division';
}
