import { allocationGroup, summarizeWorkOrderRows, type LineContext, type LineSnapshot } from '../modules/clusters/lib/allocations';
import { contentDisposition, safeFileName } from '../modules/clusters/lib/documents';
import { executionTotals, materialCost, toMilli } from '../modules/clusters/lib/money';
import { applyClusterLink } from '../modules/inventory/cluster-link';

const ctx: LineContext = { institutionId: 'INST', workOrderNumber: 'WO-1', clusterId: 'CL_1', actorLabel: 'tester', now: '2026-01-01T00:00:00.000Z' };
const line: LineSnapshot = { boqId: 'B1', slNo: '1', itemCode: 'P01', description: 'Pipe', unit: 'm', rate: 100, woQty: 10 };

describe('cluster money', () => {
  it('computes material cost with and without GST', () => {
    const lines = [{ executed_qty: 2.5, rate: 100 }, { executed_qty: 1, rate: 33.33 }];
    expect(materialCost(lines, false)).toEqual({ subtotal: 283.33, cgst: 0, sgst: 0, total: 283.33 });
    expect(materialCost(lines, true)).toEqual({ subtotal: 283.33, cgst: 25.5, sgst: 25.5, total: 334.33 });
  });

  it('computes execution totals', () => {
    const totals = executionTotals([
      { allocated_qty: 4, executed_qty: 1, rate: 10 },
      { allocated_qty: 6, executed_qty: 4, rate: 5 },
    ]);
    expect(totals).toEqual({ allocatedQty: 10, executedQty: 5, allocatedValue: 70, executedPct: 50 });
  });

  it('converts qty to integer milli-units without float drift', () => {
    expect(toMilli(0.1 + 0.2)).toBe(300);
  });
});

describe('allocationGroup', () => {
  it('returns null when nothing changes', () => {
    expect(allocationGroup(ctx, { line, exists: true, prevAllocated: 3, nextAllocated: 3, executed: 0 })).toBeNull();
  });

  it('rejects allocation below executed qty', () => {
    expect(() => allocationGroup(ctx, { line, exists: true, prevAllocated: 5, nextAllocated: 2, executed: 3 })).toThrow(/executed/);
  });

  it('rejects allocation above the work order qty', () => {
    expect(() => allocationGroup(ctx, { line, exists: false, prevAllocated: 0, nextAllocated: 11, executed: 0 })).toThrow(/balance/);
  });

  it('rejects new allocation when the BOQ item is gone', () => {
    expect(() =>
      allocationGroup(ctx, { line: { ...line, woQty: null }, exists: true, prevAllocated: 1, nextAllocated: 2, executed: 0 }),
    ).toThrow(/no longer exists/);
  });

  it('builds a guarded total update plus an undo', () => {
    const group = allocationGroup(ctx, { line, exists: false, prevAllocated: 0, nextAllocated: 4, executed: 0 });
    expect(group).not.toBeNull();
    expect(group!.items.length).toBe(2);
    expect(typeof group!.undo).toBe('function');
  });
});

describe('summarizeWorkOrderRows', () => {
  it('folds total and line rows per BOQ item', () => {
    const rows = [
      { line_key: 'B1#TOTAL', boq_id: 'B1', wo_qty_milli: 10000, allocated_milli: 7500, executed_milli: 2000 },
      { line_key: 'B1#CL_1', boq_id: 'B1', allocated_qty: 5 },
      { line_key: 'B1#CL_2', boq_id: 'B1', allocated_qty: 2.5 },
      { line_key: 'B2#TOTAL', boq_id: 'B2', wo_qty_milli: 3000, allocated_milli: 0, executed_milli: 0 },
    ];
    expect(summarizeWorkOrderRows(rows)).toEqual([
      { boq_id: 'B1', wo_qty: 10, allocated_qty: 7.5, executed_qty: 2, balance_qty: 2.5, cluster_count: 2 },
    ]);
  });
});

describe('document helpers', () => {
  it('sanitizes file names and encodes non-ASCII dispositions', () => {
    expect(safeFileName('../a b/c?.pdf')).toBe('.._a_b_c_.pdf');
    expect(contentDisposition('नक्शा.pdf', true)).toMatch(/^attachment; filename="_\.pdf"; filename\*=UTF-8''/);
  });
});

describe('applyClusterLink', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it('drops cluster fields for non-Borewell scope', async () => {
    const record: Record<string, unknown> = { project_task_scope: 'Pipeline', cluster_id: 'CL_1', cluster_name: 'X' };
    await expect(applyClusterLink('INST', record)).resolves.toEqual({ ok: true });
    expect(record).not.toHaveProperty('cluster_id');
  });

  it('keeps client values when the clusters table is not configured', async () => {
    delete process.env.CLUSTERS_TABLE;
    delete process.env.BETA_CLUSTERS_TABLE;
    const record: Record<string, unknown> = { project_task_scope: 'Borewell', cluster_id: ' CL_1 ', cluster_name: ' A ' };
    await expect(applyClusterLink('INST', record)).resolves.toEqual({ ok: true });
    expect(record).toMatchObject({ cluster_id: 'CL_1', cluster_name: 'A' });
  });

  it('rejects unverifiable clusters in strict mode', async () => {
    delete process.env.BETA_CLUSTERS_TABLE;
    process.env.CLUSTER_LINK_STRICT = 'true';
    const record: Record<string, unknown> = { cluster_id: 'CL_1' };
    await expect(applyClusterLink('INST', record)).resolves.toMatchObject({ ok: false });
  });
});
