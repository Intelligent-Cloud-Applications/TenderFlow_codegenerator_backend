import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, PutCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { handleApiError } from '../../../shared/api-errors';

/**
 * Organization units (departments, divisions, sub-divisions, sections…) per institution.
 * Table key: institutionId (HASH) + unit_id (RANGE). parent_id builds the hierarchy.
 */
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.ORG_UNITS_TABLE!;

const pickTable = (prod?: string, beta?: string) => (process.env.STAGE === 'prod' ? prod : beta);

/**
 * Records that name a department / division / sub-division. Each keeps the Organization Management id next to
 * the name; on rename the name is rewritten on every record with that id (and on older records with no id yet
 * that still carry the old name, which also get the id).
 */
const LINKED_TABLES: { table: () => string | undefined; fields: Partial<Record<'department' | 'division' | 'sub_division', [string, string]>> }[] = [
  {
    table: () => pickTable(process.env.WORK_ORDERS_TABLE, process.env.BETA_WORK_ORDERS_TABLE),
    fields: { department: ['department_name', 'department_id'], division: ['division', 'division_id'], sub_division: ['sub_division', 'sub_division_id'] },
  },
  {
    table: () => pickTable(process.env.PURCHASE_ORDERS_TABLE, process.env.BETA_PURCHASE_ORDERS_TABLE),
    fields: { department: ['department_name', 'department_id'], division: ['division', 'division_id'], sub_division: ['sub_division', 'sub_division_id'] },
  },
  {
    table: () => pickTable(process.env.STOCK_RETURN_TABLE, process.env.BETA_STOCK_RETURN_TABLE),
    fields: { department: ['department_name', 'department_id'], division: ['division', 'division_id'], sub_division: ['sub_division', 'sub_division_id'] },
  },
  {
    table: () => pickTable(process.env.CLUSTERS_TABLE, process.env.BETA_CLUSTERS_TABLE),
    fields: { department: ['department', 'department_id'], division: ['division', 'division_id'], sub_division: ['subdivision', 'subdivision_id'] },
  },
  {
    table: () => pickTable(process.env.STOCK_REQUISITION_TABLE, process.env.BETA_STOCK_REQUISITION_TABLE),
    fields: { division: ['division', 'division_id'] },
  },
];

async function recordsOf(tableName: string, institutionId: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let key: Record<string, unknown> | undefined;
  try {
    do {
      const page: { Items?: Record<string, unknown>[]; LastEvaluatedKey?: Record<string, unknown> } = await docClient.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: key,
      }));
      out.push(...((page.Items ?? []) as Record<string, unknown>[]));
      key = page.LastEvaluatedKey;
    } while (key);
    return out;
  } catch {
    // Table not keyed by institutionId: fall back to a filtered scan.
    out.length = 0;
    key = undefined;
    do {
      const page: { Items?: Record<string, unknown>[]; LastEvaluatedKey?: Record<string, unknown> } = await docClient.send(new ScanCommand({
        TableName: tableName,
        FilterExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: key,
      }));
      out.push(...((page.Items ?? []) as Record<string, unknown>[]));
      key = page.LastEvaluatedKey;
    } while (key);
    return out;
  }
}

/** Rewrites the unit's name on linked records. Returns how many records changed. */
async function cascadeRename(institutionId: string, unitType: string, unitId: string, oldName: string, newName: string): Promise<number> {
  if (unitType !== 'department' && unitType !== 'division' && unitType !== 'sub_division') return 0;
  const oldKey = oldName.trim().toLowerCase();
  let changed = 0;
  for (const link of LINKED_TABLES) {
    const tableName = link.table();
    const pair = link.fields[unitType];
    if (!tableName || !pair) continue;
    const [nameField, idField] = pair;
    const rows = await recordsOf(tableName, institutionId);
    for (const row of rows) {
      const rowId = String(row[idField] ?? '').trim();
      const rowName = String(row[nameField] ?? '').trim();
      const linked = rowId ? rowId === unitId : rowName.toLowerCase() === oldKey;
      if (!linked || (rowName === newName && rowId === unitId)) continue;
      await docClient.send(new PutCommand({ TableName: tableName, Item: { ...row, [nameField]: newName, [idField]: unitId } }));
      changed += 1;
    }
  }
  return changed;
}
const HEADERS = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };

export const ORG_UNIT_TYPES = [
  'department', 'division', 'sub_division', 'section', 'other',
  'sub_contractor', 'contractor', 'project_type', 'block', 'location', 'district', 'site_type',
  'site_incharge', 'asst_manager', 'project_manager', 'scheme', 'gram_panchayat', 'surveyor', 'site', 'document_name', 'rc_number',
  'driver_name', 'vehicle_no', 'driver_contact', 'issued_by',
] as const;

const UnitSchema = z.object({
  institutionId: z.string().min(1),
  unit_id: z.string().optional(),
  unit_type: z.enum(ORG_UNIT_TYPES),
  name: z.string().trim().min(1).max(200),
  code: z.string().trim().max(50).optional(),
  parent_id: z.string().optional().nullable(),
  description: z.string().max(1000).optional(),
  is_active: z.boolean().optional(),
  location_ids: z.array(z.enum(['bhu1', 'bwp1'])).max(2).optional(),
  created_at: z.string().optional(),
}).strict();

const json = (statusCode: number, body: unknown): APIGatewayProxyResult => ({
  statusCode, headers: HEADERS, body: JSON.stringify(body),
});

async function listUnits(institutionId: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: 'institutionId = :i',
      ExpressionAttributeValues: { ':i': institutionId },
      ExclusiveStartKey: key,
    }));
    out.push(...((page.Items ?? []) as Record<string, unknown>[]));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);
  return out;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const method = event.httpMethod.toUpperCase();
    const institutionId = event.pathParameters?.institutionId ?? '';
    const unitId = event.pathParameters?.unitId ?? '';

    if (method === 'GET') {
      if (!institutionId) return json(400, { error: 'institutionId is required' });
      const items = await listUnits(institutionId);
      items.sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
      return json(200, { items });
    }

    if (method === 'DELETE') {
      if (!institutionId || !unitId) return json(400, { error: 'institutionId and unitId are required' });
      const all = await listUnits(institutionId);
      if (all.some((u) => u.parent_id === unitId)) {
        return json(409, { error: 'Remove or move the child units first.' });
      }
      await docClient.send(new DeleteCommand({ TableName: TABLE, Key: { institutionId, unit_id: unitId } }));
      return json(200, { deleted: unitId });
    }

    if (method === 'POST' || method === 'PUT') {
      const raw = event.body ? JSON.parse(event.body) : {};
      if (institutionId && !raw.institutionId) raw.institutionId = institutionId;
      if (unitId) raw.unit_id = unitId;
      const parsed = UnitSchema.safeParse(raw);
      if (!parsed.success) return json(400, { error: 'Invalid organization unit', issues: parsed.error.issues });
      const data = parsed.data;
      // Departments/divisions are stored in capitals (matches work order data).
      if (['department', 'division', 'sub_division', 'section', 'site', 'rc_number', 'vehicle_no'].includes(data.unit_type)) data.name = data.name.toUpperCase();

      const all = await listUnits(data.institutionId);
      const id = method === 'PUT' ? data.unit_id : (data.unit_id || `ORG-${randomUUID().slice(0, 8).toUpperCase()}`);
      if (!id) return json(400, { error: 'unit_id is required' });
      const existing = all.find((u) => u.unit_id === id);
      if (method === 'PUT' && !existing) return json(404, { error: 'Organization unit not found' });

      const parentId = data.parent_id || null;
      if (parentId) {
        if (parentId === id) return json(400, { error: 'A unit cannot be its own parent' });
        if (!all.some((u) => u.unit_id === parentId)) return json(400, { error: 'Parent unit not found' });
        // Prevent cycles: walk up from the parent.
        let cursor: string | null = parentId;
        const seen = new Set<string>();
        while (cursor && !seen.has(cursor)) {
          if (cursor === id) return json(400, { error: 'This parent would create a loop' });
          seen.add(cursor);
          cursor = (all.find((u) => u.unit_id === cursor)?.parent_id as string | null) ?? null;
        }
      }
      const duplicate = all.find((u) => u.unit_id !== id
        && u.unit_type === data.unit_type
        && (u.parent_id ?? null) === parentId
        && String(u.name ?? '').trim().toLowerCase() === data.name.trim().toLowerCase());
      if (duplicate) return json(409, { error: 'A unit with this name already exists here', item: duplicate });

      const now = new Date().toISOString();
      const item = {
        ...(existing ?? {}),
        ...data,
        unit_id: id,
        parent_id: parentId,
        is_active: data.is_active ?? (existing?.is_active as boolean | undefined) ?? true,
        created_at: (existing?.created_at as string | undefined) ?? now,
        updated_at: now,
      };
      await docClient.send(new PutCommand({ TableName: TABLE, Item: item }));
      const oldName = String(existing?.name ?? '');
      let renamed_records = 0;
      if (method === 'PUT' && oldName && oldName !== item.name) {
        renamed_records = await cascadeRename(data.institutionId, data.unit_type, id, oldName, item.name);
      }
      return json(method === 'POST' ? 201 : 200, { ...item, renamed_records });
    }

    return json(405, { error: 'Method not allowed' });
  } catch (error) {
    return handleApiError(error, event, 'org-units');
  }
};
