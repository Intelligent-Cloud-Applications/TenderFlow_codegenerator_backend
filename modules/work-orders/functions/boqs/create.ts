import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase, pickCoalesced } from '../../../shared/field-schema';
import { validateWrite } from '../../../shared/schemas';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.BOQ_ITEMS_TABLE
  : process.env.BETA_BOQ_ITEMS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

type BoqType = 'supply' | 'service' | 'local_purchase';

const ALLOWED_TYPES: BoqType[] = ['supply', 'service', 'local_purchase'];

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseNum(v: unknown): number | undefined {
  if (v == null || v === '') return undefined;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? n : undefined;
}

function resolveInstitutionId(
  event: APIGatewayProxyEvent,
  parsed: Record<string, unknown>,
  firstRow: Record<string, unknown> | undefined,
): string | undefined {
  const fromQuery = event.queryStringParameters?.institutionId;
  const fromRoot = typeof parsed.institutionId === 'string' ? parsed.institutionId : undefined;
  const fromRow = typeof firstRow?.institutionId === 'string' ? firstRow.institutionId : undefined;
  const raw = fromQuery ?? fromRoot ?? fromRow;
  return raw ? stripWrappingQuotes(raw) : undefined;
}

function buildBoqNumber(row: Record<string, unknown>, wo: string): string | undefined {
  const explicit = String(pickCoalesced(row, 'boq_id') ?? '').trim();
  if (explicit) return explicit;
  const serial = pickCoalesced(row, 'sl_no');
  const serialStr = serial != null ? String(serial).trim() : '';
  if (wo && serialStr) return `${wo}-${serialStr}`;
  return undefined;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const rows: Record<string, unknown>[] = Array.isArray(parsed.boqs)
      ? (parsed.boqs as Record<string, unknown>[])
      : [parsed];

    if (rows.length === 0) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body must be a BOQ object or { boqs: [...] } with at least one line' }),
      };
    }

    const institutionId = resolveInstitutionId(event, parsed, rows[0]);
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({
          error: 'institutionId is required (query param, body.institutionId, or each line item)',
        }),
      };
    }

    const sharedBoqDate =
      typeof pickCoalesced(parsed, 'boq_date') === 'string'
        ? (pickCoalesced(parsed, 'boq_date') as string)
        : undefined;
    let sharedBoqType: BoqType = 'supply';
    const parsedSharedType = pickCoalesced(parsed, 'boq_type');
    if (parsedSharedType != null && String(parsedSharedType).length > 0) {
      if (!ALLOWED_TYPES.includes(parsedSharedType as BoqType)) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: `boq_type must be one of: ${ALLOWED_TYPES.join(', ')}` }),
        };
      }
      sharedBoqType = parsedSharedType as BoqType;
    }

    const now = new Date().toISOString();
    const results: Record<string, unknown>[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = coalesceToSnakeCase(rows[i], { deep: true });
      const wo = String(row.work_order_number ?? '').trim();
      if (!wo) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({
            error: 'work_order_number is required',
            index: i,
          }),
        };
      }

      const boqNumber = buildBoqNumber(rows[i], wo);
      if (!boqNumber) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({
            error: 'boq_id is required, or provide sl_no with work_order_number to form {wo}-{serial}',
            index: i,
          }),
        };
      }

      const rowBoqType = (row.boq_type as BoqType | undefined) ?? sharedBoqType;
      if (!ALLOWED_TYPES.includes(rowBoqType)) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({
            error: `boq_type must be one of: ${ALLOWED_TYPES.join(', ')}`,
            index: i,
          }),
        };
      }

      const qty = parseNum(row.quantity);
      const amount = parseNum(row.amount);
      const rate = parseNum(row.rate);
      const itemDescription = row.item_description as string | undefined;
      const serialNumber = row.sl_no != null ? String(row.sl_no).trim() : undefined;

      const item: Record<string, unknown> = {
        institutionId,
        boq_id: boqNumber,
        work_order_number: wo,
        boq_type: rowBoqType,
        created_at: (row.created_at as string | undefined) ?? now,
        updated_at: now,
      };

      const boqDate = (row.boq_date as string | undefined) ?? sharedBoqDate;
      if (boqDate) item.boq_date = boqDate;
      if (itemDescription) item.item_description = itemDescription;
      if (qty !== undefined) item.quantity = qty;
      if (amount !== undefined) item.amount = amount;
      if (rate !== undefined) item.rate = rate;
      if (serialNumber) item.sl_no = serialNumber;
      if (row.ocr_fields && typeof row.ocr_fields === 'object') item.ocr_fields = row.ocr_fields;
      if (row.selection_type !== undefined) item.selection_type = row.selection_type;
      if (row.item_id !== undefined) item.item_id = row.item_id;
      if (row.group_id !== undefined) item.group_id = row.group_id;
      if (row.group_item_details !== undefined) item.group_item_details = row.group_item_details;
      if (row.unit !== undefined) item.unit = row.unit;
      if (row.status !== undefined) item.status = row.status;

      const validated = validateWrite('boq_items', item);
      if (!validated.success) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({
            error: 'Schema validation failed',
            entity: 'boq_items',
            index: i,
            message: validated.message,
            details: validated.details,
          }),
        };
      }

      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: validated.data,
        }),
      );

      results.push(validated.data);
    }

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify({
        message:
          rows.length > 1 ? `${rows.length} BOQ lines created successfully` : 'BOQ created successfully',
        count: results.length,
        data: results,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'boqs/create');
  }
};
