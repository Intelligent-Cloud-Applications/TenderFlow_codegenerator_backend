// Copies distinct departments and divisions from PROD work orders (read-only)
// into the BETA organization units table. Usage: node scripts/seed-org-units-from-prod.mjs [--write]
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';

const WRITE = process.argv.includes('--write');
const PROD_TABLE = process.env.WORK_ORDERS_TABLE || 'tenderflow_work_orders';
const TARGET_TABLE = 'tenderflow-org-units-dev';
const prod = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
const beta = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-2' }));

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const title = (v) => clean(v).toLowerCase().replace(/(^|[\s\-/(])([a-z])/g, (m, p, c) => p + c.toUpperCase());
const key = (v) => clean(v).toLowerCase();

const rows = [];
let start;
do {
  const page = await prod.send(new ScanCommand({
    TableName: PROD_TABLE,
    ProjectionExpression: 'institutionId, department_name, division',
    ExclusiveStartKey: start,
  }));
  rows.push(...(page.Items ?? []));
  start = page.LastEvaluatedKey;
} while (start);

// institution -> dept key -> { name, divisions: Map }
const byInst = new Map();
for (const r of rows) {
  const inst = clean(r.institutionId), dept = clean(r.department_name).toUpperCase(), div = clean(r.division).toUpperCase();
  if (!inst || !dept) continue;
  if (!byInst.has(inst)) byInst.set(inst, new Map());
  const depts = byInst.get(inst);
  if (!depts.has(key(dept))) depts.set(key(dept), { name: dept, divisions: new Map() });
  if (div) depts.get(key(dept)).divisions.set(key(div), div);
}

let created = 0, skipped = 0;
for (const [inst, depts] of byInst) {
  const existing = [];
  if (WRITE) {
    let k;
    do {
      const p = await beta.send(new QueryCommand({ TableName: TARGET_TABLE, KeyConditionExpression: 'institutionId = :i', ExpressionAttributeValues: { ':i': inst }, ExclusiveStartKey: k }));
      existing.push(...(p.Items ?? [])); k = p.LastEvaluatedKey;
    } while (k);
  }
  const find = (type, name, parent) => existing.find((u) => u.unit_type === type && key(u.name) === key(name) && (u.parent_id ?? null) === (parent ?? null));
  const now = new Date().toISOString();
  const put = async (item) => { if (WRITE) await beta.send(new PutCommand({ TableName: TARGET_TABLE, Item: item })); existing.push(item); created++; };

  for (const { name, divisions } of depts.values()) {
    let dept = find('department', name, null);
    if (dept) skipped++;
    else {
      dept = { institutionId: inst, unit_id: `ORG-${randomUUID().slice(0, 8).toUpperCase()}`, unit_type: 'department', name, parent_id: null, is_active: true, created_at: now, updated_at: now };
      await put(dept);
    }
    for (const div of divisions.values()) {
      if (find('division', div, dept.unit_id)) { skipped++; continue; }
      await put({ institutionId: inst, unit_id: `ORG-${randomUUID().slice(0, 8).toUpperCase()}`, unit_type: 'division', name: div, parent_id: dept.unit_id, is_active: true, created_at: now, updated_at: now });
    }
    console.log(`${inst} | ${name}: ${[...divisions.values()].join(', ') || '(no divisions)'}`);
  }
}
console.log(`\nProd work orders scanned: ${rows.length}. ${WRITE ? 'Created' : 'Would create'}: ${created}. Already present: ${skipped}.`);
