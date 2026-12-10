// Gives every work order, purchase order, cluster, stock return and requisition the Organization Management id
// of its department / division / sub-division, creating any units that are missing. After this, renaming a unit
// in Organization Management updates the name everywhere (org-units handler, cascadeRename).
//
// Usage (from the backend folder):
//   node --env-file=.env scripts/link-org-units.mjs --stage beta            # dry run: report only
//   node --env-file=.env scripts/link-org-units.mjs --stage beta --write    # create units + write ids
//   ...same with --stage prod
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';

const args = process.argv.slice(2);
const WRITE = args.includes('--write');
const STAGE = args[args.indexOf('--stage') + 1] === 'prod' ? 'prod' : 'beta';
const prod = STAGE === 'prod';
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: prod ? 'us-east-1' : 'us-east-2' }));
const ORG_TABLE = prod ? 'tenderflow-org-units-prod' : 'tenderflow-org-units-dev';
const env = (name, fallback) => (prod ? process.env[name] : process.env[`BETA_${name}`]) || fallback;

const ALL = { department: ['department_name', 'department_id'], division: ['division', 'division_id'], sub_division: ['sub_division', 'sub_division_id'] };
const TABLES = [
  { label: 'work orders', name: env('WORK_ORDERS_TABLE'), fields: ALL },
  { label: 'purchase orders', name: env('PURCHASE_ORDERS_TABLE'), fields: ALL },
  { label: 'stock returns', name: env('STOCK_RETURN_TABLE'), fields: ALL },
  {
    label: 'clusters',
    name: env('CLUSTERS_TABLE', prod ? 'tenderflow_clusters' : 'beta_tenderflow_clusters'),
    fields: { department: ['department', 'department_id'], division: ['division', 'division_id'], sub_division: ['subdivision', 'subdivision_id'] },
  },
  { label: 'requisitions', name: env('STOCK_REQUISITION_TABLE'), fields: { division: ['division', 'division_id'] } },
];

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const key = (v) => clean(v).toLowerCase();
const PARENT = { department: null, division: 'department', sub_division: 'division' };

async function scanAll(TableName) {
  const out = [];
  let k;
  do {
    const p = await db.send(new ScanCommand({ TableName, ExclusiveStartKey: k }));
    out.push(...(p.Items ?? []));
    k = p.LastEvaluatedKey;
  } while (k);
  return out;
}

async function unitsOf(institutionId) {
  const out = [];
  let k;
  do {
    const p = await db.send(new QueryCommand({
      TableName: ORG_TABLE,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: { ':i': institutionId },
      ExclusiveStartKey: k,
    }));
    out.push(...(p.Items ?? []));
    k = p.LastEvaluatedKey;
  } while (k);
  return out;
}

console.log(`${WRITE ? 'WRITE' : 'DRY RUN'} on ${STAGE} (${ORG_TABLE})`);
const loaded = [];
for (const t of TABLES) {
  if (!t.name) { console.log(`  skip ${t.label}: no table name in .env`); continue; }
  loaded.push({ ...t, rows: await scanAll(t.name) });
}

const unitsByInst = new Map();
const units = async (inst) => {
  if (!unitsByInst.has(inst)) unitsByInst.set(inst, await unitsOf(inst));
  return unitsByInst.get(inst);
};
let createdUnits = 0;

// Find (or create) the unit for a name under its parent. Departments match by name alone.
async function resolve(inst, type, name, parentId) {
  const list = await units(inst);
  const n = key(name);
  const match = list.find((u) => u.unit_type === type && key(u.name) === n && (type === 'department' || (u.parent_id ?? null) === (parentId ?? null)))
    ?? (type !== 'department' ? list.find((u) => u.unit_type === type && key(u.name) === n) : undefined);
  if (match) return match;
  const now = new Date().toISOString();
  const unit = {
    institutionId: inst,
    unit_id: `ORG-${randomUUID().slice(0, 8).toUpperCase()}`,
    unit_type: type,
    name: clean(name).toUpperCase(),
    parent_id: PARENT[type] ? (parentId ?? null) : null,
    is_active: true,
    created_at: now,
    updated_at: now,
  };
  if (WRITE) await db.send(new PutCommand({ TableName: ORG_TABLE, Item: unit }));
  list.push(unit);
  createdUnits += 1;
  console.log(`  + ${type} ${unit.name}`);
  return unit;
}

for (const t of loaded) {
  let linked = 0;
  for (const row of t.rows) {
    const inst = clean(row.institutionId);
    if (!inst) continue;
    const next = { ...row };
    let parentId = null;
    for (const type of ['department', 'division', 'sub_division']) {
      const pair = t.fields[type];
      if (!pair) continue;
      const [nameField, idField] = pair;
      const name = clean(row[nameField]);
      if (!name) { parentId = null; continue; }
      const unit = await resolve(inst, type, name, parentId);
      next[idField] = unit.unit_id;
      parentId = unit.unit_id;
    }
    const changed = Object.values(t.fields).some(([, idField]) => next[idField] !== row[idField]);
    if (!changed) continue;
    if (WRITE) await db.send(new PutCommand({ TableName: t.name, Item: next }));
    linked += 1;
  }
  console.log(`${t.label}: ${t.rows.length} records, ${linked} ${WRITE ? 'linked' : 'would be linked'}`);
}
console.log(`units ${WRITE ? 'created' : 'to create'}: ${createdUnits}`);
