import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';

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

/** `boqNumber` / `boq_id` = explicit, or `${work_order_number}-${serialNumber}`. */
function buildBoqNumber(row: Record<string, unknown>, wo: string): string | undefined {
  const explicit = String(row.boqNumber ?? row.boq_id ?? '').trim();
  if (explicit) return explicit;
  const serial = row.serialNumber != null ? String(row.serialNumber).trim() : '';
  if (wo && serial) return `${wo}-${serial}`;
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
      typeof parsed.boqDate === 'string' ? parsed.boqDate : undefined;
    let sharedBoqType: BoqType = 'supply';
    if (parsed.boqType != null && String(parsed.boqType).length > 0) {
      if (!ALLOWED_TYPES.includes(parsed.boqType as BoqType)) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: `boqType must be one of: ${ALLOWED_TYPES.join(', ')}` }),
        };
      }
      sharedBoqType = parsed.boqType as BoqType;
    }

    const now = new Date().toISOString();
    const results: Record<string, unknown>[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const wo = String(row.work_order_number ?? row.woNumber ?? '').trim();
      if (!wo) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({
            error: 'work_order_number or woNumber is required',
            index: i,
          }),
        };
      }

      const boqNumber = buildBoqNumber(row, wo);
      if (!boqNumber) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({
            error: 'boqNumber is required, or provide serialNumber with work_order_number to form {wo}-{serial}',
            index: i,
          }),
        };
      }

      const rowBoqType = (row.boqType ?? row.boq_type) as BoqType | undefined;
      const boqType = rowBoqType ?? sharedBoqType;
      if (!ALLOWED_TYPES.includes(boqType)) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({
            error: `boqType must be one of: ${ALLOWED_TYPES.join(', ')}`,
            index: i,
          }),
        };
      }

      const qty = parseNum(row.qty ?? row.quantity);
      const amount = parseNum(row.amount);
      const rate = parseNum(row.rate);
      const itemDescription =
        (row.itemDescription as string | undefined) ??
        (row.description as string | undefined) ??
        (row.item_description as string | undefined);
      const serialNumber = row.serialNumber != null
        ? String(row.serialNumber).trim()
        : (row.sl_no != null ? String(row.sl_no).trim() : undefined);
      const ocrFields = row.ocr_fields ?? row.ocrFields;
      const selectionType = row.selection_type ?? row.selectionType;
      const itemId = row.itemId ?? row.item_id;
      const groupId = row.groupId ?? row.group_id;
      const groupItemDetails = row.group_item_details ?? row.groupItemDetails;

      const item = {
        ...row,
        institutionId,
        boqNumber,
        boq_id: (row.boq_id as string | undefined) ?? boqNumber,
        work_order_number: wo,
        woNumber: wo,
        boqDate: (row.boqDate as string | undefined) ?? sharedBoqDate,
        boqType,
        boq_type: boqType,
        itemDescription,
        ...(itemDescription
          ? { item_description: itemDescription, description: itemDescription }
          : {}),
        ...(qty !== undefined ? { qty, quantity: qty } : {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(rate !== undefined ? { rate } : {}),
        ...(serialNumber ? { serialNumber, sl_no: serialNumber } : {}),
        ...(ocrFields && typeof ocrFields === 'object' ? { ocr_fields: ocrFields } : {}),
        ...(selectionType !== undefined ? { selection_type: selectionType } : {}),
        ...(itemId !== undefined ? { itemId, item_id: itemId } : {}),
        ...(groupId !== undefined ? { groupId, group_id: groupId } : {}),
        ...(groupItemDetails !== undefined
          ? { group_item_details: groupItemDetails, groupItemDetails }
          : {}),
        created_at: (row.created_at as string | undefined) ?? now,
        updated_at: now,
      };

      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: item,
        }),
      );

      results.push(item);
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
