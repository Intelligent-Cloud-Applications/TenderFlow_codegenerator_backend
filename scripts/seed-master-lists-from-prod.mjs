// Copies distinct master-list values (contractors, project types, blocks, locations, sub-contractors,
// site people, districts, site types) from PROD (read-only) into the BETA org units table.
// Usage: node scripts/seed-master-lists-from-prod.mjs [--stage beta|prod] [--write]
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, QueryCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';

const WRITE = process.argv.includes('--write');
const STAGE = process.argv.includes('--stage') ? process.argv[process.argv.indexOf('--stage') + 1] : 'beta';
const TARGET = STAGE === 'prod' ? 'tenderflow-org-units-prod' : 'tenderflow-org-units-dev';
const prod = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
// Writes go to the target stage's org units table (beta: us-east-2, prod: us-east-1).
const beta = DynamoDBDocumentClient.from(new DynamoDBClient({ region: STAGE === 'prod' ? 'us-east-1' : 'us-east-2' }));
const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const title = (v) => clean(v).replace(/\s*,\s*/g, ', ').toLowerCase().replace(/(^|[\s\-/(.])([a-z])/g, (m, p, c) => p + c.toUpperCase());

const bad = (v) => !v || ['-', '—', 'na', 'n/a', 'null', 'undefined'].includes(v.toLowerCase());

async function scanAll(table, fields) {
  const out = []; let k;
  try {
    do {
      const p = await prod.send(new ScanCommand({ TableName: table, ExclusiveStartKey: k }));
      out.push(...(p.Items ?? [])); k = p.LastEvaluatedKey;
    } while (k);
  } catch (e) { console.warn(`skip ${table}: ${e.message}`); }
  return out.map((r) => Object.fromEntries(['institutionId', ...fields].map((f) => [f, r[f]])));
}

// [table, { unit_type: [source fields] }]
const SOURCES = [
  [process.env.WORK_ORDERS_TABLE || 'tenderflow_work_orders', {
    contractor: ['contractor_name'], project_type: ['project_type'], scheme: ['scheme_name'], block: ['block_name'], location: ['location'],
  }],
  [process.env.STOCK_REQUISITION_TABLE || 'tenderflow_stock_requisition', {
    sub_contractor: ['group_name'], site_incharge: ['site_incharge', 'site_in_charge'],
    asst_manager: ['asst_manager', 'assistant_manager'], project_manager: ['project_manager'],
  }],
  [process.env.CLUSTERS_TABLE || 'tenderflow_clusters', { district: ['district'], site_type: ['site_type'], block: ['block'], gram_panchayat: ['gram_panchayat'], surveyor: ['surveyed_by'], site: ['village', 'name'] }],
];

const wanted = new Map(); // inst -> type -> Map(lower -> name)
for (const [table, map] of SOURCES) {
  const rows = await scanAll(table, Object.values(map).flat());
  console.log(`${table}: ${rows.length} rows`);
  for (const r of rows) {
    const inst = clean(r.institutionId); if (!inst) continue;
    for (const [type, fields] of Object.entries(map)) {
      for (const f of fields) {
        const v = type === 'site' ? clean(r[f]).toUpperCase() : title(r[f]); if (bad(v)) continue;
        if (!wanted.has(inst)) wanted.set(inst, new Map());
        const t = wanted.get(inst); if (!t.has(type)) t.set(type, new Map());
        t.get(type).set(v.toLowerCase(), v);
      }
    }
  }
}

let created = 0, skipped = 0;
for (const [inst, types] of wanted) {
  const existing = [];
  if (WRITE) { let k; do { const p = await beta.send(new QueryCommand({ TableName: TARGET, KeyConditionExpression: 'institutionId = :i', ExpressionAttributeValues: { ':i': inst }, ExclusiveStartKey: k })); existing.push(...(p.Items ?? [])); k = p.LastEvaluatedKey; } while (k); }
  for (const [type, names] of types) {
    for (const name of names.values()) {
      if (existing.some((u) => u.unit_type === type && String(u.name).toLowerCase() === name.toLowerCase())) { skipped++; continue; }
      const now = new Date().toISOString();
      if (WRITE) await beta.send(new PutCommand({ TableName: TARGET, Item: { institutionId: inst, unit_id: `ORG-${randomUUID().slice(0, 8).toUpperCase()}`, unit_type: type, name, parent_id: null, is_active: true, created_at: now, updated_at: now } }));
      created++;
    }
    console.log(`${inst} | ${type}: ${[...names.values()].join(', ')}`);
  }
}
console.log(`\n${WRITE ? 'Created' : 'Would create'}: ${created}. Already present: ${skipped}.`);
