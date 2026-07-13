const fs = require('fs');
const path = require('path');

const inv = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../schema-samples/beta-table-inventory.json'), 'utf8')
);

const meta = {
  work_orders: { id: 'WORK_ORDERS', pk: 'institutionId', sk: 'work_order_number', gsi: [], fks: [], note: 'Division sheet SK: __DIVISION_SHEET__#{dept}#{division}' },
  boq_items: { id: 'BOQ_ITEMS', pk: 'institutionId', sk: 'boq_id', gsi: [], fks: ['work_order_number', 'item_id', 'group_id'] },
  purchase_orders: { id: 'PURCHASE_ORDERS', pk: 'institutionId', sk: 'po_number', gsi: [], fks: ['work_order_number', 'vendor_id'] },
  vendors: { id: 'VENDORS', pk: 'institutionId', sk: 'vendor_id', gsi: [], fks: [] },
  actions: {
    id: 'ACTIONS', pk: 'institutionId', sk: 'action_id',
    gsi: [{ name: 'actiontype', pk: 'action_type' }, { name: 'work_order_id', pk: 'work_order_id' }, { name: 'itemId_Index', pk: 'itemId' }],
    fks: ['item_id', 'work_order_number', 'work_order_id', 'store_id', 'requisition_id', 'po_number', 'adjustment_id', 'challan_id'],
    note: 'Central audit log',
  },
  items: { id: 'ITEMS', pk: 'institutionId', sk: 'item_id', gsi: [{ name: 'item_name', pk: 'item_name' }, { name: 'institutionId-item_name', pk: 'institutionId', sk: 'item_name' }], fks: [] },
  items_group: { id: 'ITEMS_GROUP', pk: 'institutionId', sk: 'group_id', gsi: [], fks: [] },
  stocks: { id: 'STOCKS', pk: 'institutionId', sk: 'stock_id', gsi: [], fks: ['product_id'] },
  store_management: { id: 'STORE_MANAGEMENT', pk: 'institutionId', sk: 'store_id', gsi: [], fks: [] },
  stock_requisition: { id: 'STOCK_REQUISITION', pk: 'institutionId', sk: 'requisition_id', gsi: [], fks: ['linked_work_order'] },
  reconciliation: { id: 'RECONCILIATION', pk: 'institutionId', sk: 'reconciliation_id', gsi: [], fks: [] },
  stock_issue: { id: 'STOCK_ISSUE', pk: 'institutionId', sk: 'issue_id', gsi: [], fks: ['work_order_number', 'store_id', 'requisition_no'] },
  stock_return: { id: 'STOCK_RETURN', pk: 'institutionId', sk: 'return_id', gsi: [], fks: ['work_order_number', 'store_id'] },
  stock_adjustment: { id: 'STOCK_ADJUSTMENT', pk: 'institutionId', sk: 'adjustment_id', gsi: [], fks: ['store_id'] },
  profile: { id: 'PROFILE', pk: 'institution', sk: 'cognitoId', gsi: [], fks: [], note: 'PK is institution (not institutionId). RBAC via permissions/modules.' },
};

const collectedAt = new Date().toISOString();
const SCHEMA = {};

for (const [entity, m] of Object.entries(meta)) {
  const row = inv[entity];
  if (!row) {
    console.error('Missing entity in inventory:', entity);
    continue;
  }
  const fieldMeta = {};
  const fields = Object.keys(row.fields || {}).sort((a, b) => a.localeCompare(b));
  for (const [name, f] of Object.entries(row.fields || {})) {
    let sample = f.sample;
    if (typeof sample === 'string' && sample.length > 60) sample = sample.slice(0, 57) + '...';
    fieldMeta[name] = { type: f.primaryKind, pct: f.presencePct, sample };
  }
  SCHEMA[m.id] = {
    pk: m.pk,
    sk: m.sk,
    gsi: m.gsi,
    fks: m.fks,
    tableName: row.tableName,
    itemCount: row.itemCount,
    collectedAt,
    fields,
    fieldMeta,
    ...(m.note ? { note: m.note } : {}),
  };
}

const htmlPath = path.join(__dirname, '../../architecture-explorer.html');
let html = fs.readFileSync(htmlPath, 'utf8');

const schemaLine = `const SCHEMA = ${JSON.stringify(SCHEMA)};`;
if (!html.match(/const SCHEMA = \{/)) {
  console.error('Could not find SCHEMA constant in HTML');
  process.exit(1);
}
html = html.replace(/const SCHEMA = \{[\s\S]*?\};/, schemaLine);

const betaMeta = `const BETA_META = { collectedAt: ${JSON.stringify(collectedAt)}, region: "us-east-2", source: "beta-table-inventory.json" };`;
if (html.includes('const BETA_META')) {
  html = html.replace(/const BETA_META = \{[\s\S]*?\};/, betaMeta);
} else {
  html = html.replace(/const TABLES = Object\.entries\(SCHEMA\)/, `${betaMeta}\nconst TABLES = Object.entries(SCHEMA)`);
}

fs.writeFileSync(htmlPath, html);
console.log('Updated', htmlPath);
for (const [k, v] of Object.entries(SCHEMA)) {
  console.log(`  ${k}: ${v.fields.length} fields, ${v.itemCount} items (${v.tableName})`);
}
