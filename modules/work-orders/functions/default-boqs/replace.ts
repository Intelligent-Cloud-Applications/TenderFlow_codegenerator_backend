import { isSupplyBoqType } from '../../../shared/boq-types';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { pickCoalesced } from '../../../shared/field-schema';
import {
  DEFAULT_BOQ_HEADERS,
  buildDefaultBoqId,
  defaultBoqTableName,
  normalizeWorkOrderType,
  normalizeDefaultBoqType,
  normalizeSelectionType,
  parseNum,
  roundMoney,
  formatDefaultBoqRecord,
  queryDefaultBoqByType,
} from '../../default-boq-shared';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const BATCH_WRITE_LIMIT = 25;

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

type ParsedRow = {
  description: string;
  unit: string;
  qty: number;
  rate: number;
  amount: number;
  boqType: ReturnType<typeof normalizeDefaultBoqType>;
  selectionType: 'item' | 'group';
  itemId: string;
  groupId: string;
};

function parseRow(
  raw: Record<string, unknown>,
  index: number,
): { row?: ParsedRow; error?: string } {
  const boqType = normalizeDefaultBoqType(pickCoalesced(raw, 'boq_type') ?? raw.boqType);
  const selectionType = normalizeSelectionType(
    pickCoalesced(raw, 'selection_type') ?? raw.selectionType,
  );
  const itemId = String(pickCoalesced(raw, 'item_id') ?? raw.itemId ?? '').trim();
  const groupId = String(pickCoalesced(raw, 'group_id') ?? raw.groupId ?? '').trim();
  const description = String(
    pickCoalesced(raw, 'description_of_items')
      ?? raw.descriptionOfItems
      ?? raw.description
      ?? '',
  ).trim();

  if (isSupplyBoqType(boqType)) {
    if (!description && !itemId && !groupId) {
      return { error: `Row ${index + 1}: supply rows require an item, group, or description` };
    }
  } else if (!description) {
    return { error: `Row ${index + 1}: description_of_items is required` };
  }

  const unit = String(raw.unit ?? '').trim();
  const qty = parseNum(pickCoalesced(raw, 'qty') ?? raw.quantity);
  const rate = parseNum(raw.rate);
  const amountRaw = pickCoalesced(raw, 'amount') ?? raw.amount;
  const amount =
    amountRaw != null && String(amountRaw).trim() !== ''
      ? roundMoney(parseNum(amountRaw))
      : roundMoney(qty * rate);

  return {
    row: {
      description,
      unit,
      qty,
      rate,
      amount,
      boqType,
      selectionType,
      itemId,
      groupId,
    },
  };
}

async function flushBatchWrite(
  tableName: string,
  requests: Array<Record<string, unknown>>,
): Promise<void> {
  if (requests.length === 0) return;

  for (let i = 0; i < requests.length; i += BATCH_WRITE_LIMIT) {
    let pending = requests.slice(i, i + BATCH_WRITE_LIMIT);
    let attempts = 0;

    while (pending.length > 0 && attempts < 10) {
      const res = await docClient.send(
        new BatchWriteCommand({
          RequestItems: {
            [tableName]: pending,
          },
        }),
      );
      const unprocessed = res.UnprocessedItems?.[tableName] ?? [];
      pending = unprocessed as typeof pending;
      attempts += 1;
      if (pending.length > 0) {
        await new Promise((r) => setTimeout(r, 200 * attempts));
      }
    }

    if (pending.length > 0) {
      throw new Error('Failed to complete default BOQ batch write after retries');
    }
  }
}

/** Full replace of default BOQ rows for one work-order type in a single request. */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const institutionIdRaw =
      event.pathParameters?.institutionId ?? event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripQuotes(decodeURIComponent(institutionIdRaw)) : '';
    const workOrderType = normalizeWorkOrderType(
      decodeURIComponent(event.pathParameters?.workOrderType ?? ''),
    );

    if (!institutionId || !workOrderType) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'institutionId and workOrderType are required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const rawItems = Array.isArray(parsed.items)
      ? parsed.items
      : Array.isArray(parsed.rows)
        ? parsed.rows
        : null;

    if (!rawItems) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'items array is required' }),
      };
    }

    const rows: ParsedRow[] = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      const entry = rawItems[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return {
          statusCode: 400,
          headers: DEFAULT_BOQ_HEADERS,
          body: JSON.stringify({ error: `Row ${i + 1}: invalid item payload` }),
        };
      }
      const result = parseRow(entry as Record<string, unknown>, i);
      if (result.error) {
        return {
          statusCode: 400,
          headers: DEFAULT_BOQ_HEADERS,
          body: JSON.stringify({ error: result.error }),
        };
      }
      rows.push(result.row!);
    }

    const tableName = defaultBoqTableName();
    const existing = await queryDefaultBoqByType(institutionId, workOrderType);
    const now = new Date().toISOString();

    const deleteRequests = existing.map((row) => ({
      DeleteRequest: {
        Key: {
          institutionId,
          default_boq_id: String(row.default_boq_id ?? buildDefaultBoqId(workOrderType, parseNum(row.sl_no))),
        },
      },
    }));

    const nextItems: Record<string, unknown>[] = rows.map((row, index) => {
      const slNo = index + 1;
      const defaultBoqId = buildDefaultBoqId(workOrderType, slNo);
      return {
        institutionId,
        default_boq_id: defaultBoqId,
        work_order_type: workOrderType,
        project_type: workOrderType,
        sl_no: slNo,
        description_of_items: row.description,
        unit: row.unit,
        qty: row.qty,
        rate: row.rate,
        amount: row.amount,
        boq_type: row.boqType,
        selection_type: isSupplyBoqType(row.boqType) ? row.selectionType : 'item',
        ...(row.itemId ? { item_id: row.itemId } : {}),
        ...(row.groupId ? { group_id: row.groupId } : {}),
        record_type: 'default_boq_template',
        created_at: now,
        updated_at: now,
      };
    });

    const putRequests = nextItems.map((Item) => ({ PutRequest: { Item } }));

    await flushBatchWrite(tableName, deleteRequests);
    await flushBatchWrite(tableName, putRequests);

    return {
      statusCode: 200,
      headers: DEFAULT_BOQ_HEADERS,
      body: JSON.stringify({
        message: 'Default BOQ saved',
        institutionId,
        work_order_type: workOrderType,
        count: nextItems.length,
        items: nextItems.map((item) => formatDefaultBoqRecord(item)),
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'default-boqs/replace');
  }
};
