import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  queryByInstitution,
  scanTable,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.BOQ_ITEMS_TABLE
  : process.env.BETA_BOQ_ITEMS_TABLE;

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

/** Item-master fields copied onto BOQ rows so the client needs no per-item lookups. */
const ITEM_FIELDS = ['item_name', 'item_code', 'unit', 'category', 'sub_category', 'item_rate', 'rate', 'location', 'locations', 'bhubaneshwar', 'bhwanipatna', 'bhubaneshwarMap', 'bhwanipatnaMap'];

function rowItemId(row: Record<string, unknown>): string {
  return String(row.item_id ?? row.itemId ?? '').trim();
}

const DETAIL_KEYS = ['group_item_details', 'groupItemDetails', 'group_items', 'groupItems', 'expanded_items', 'expandedItems', 'items', 'details'];

function groupDetails(row: Record<string, unknown>): Record<string, unknown>[] {
  for (const key of DETAIL_KEYS) {
    let v = row[key];
    if (typeof v === 'string') {
      try { v = JSON.parse(v); } catch { continue; }
    }
    if (Array.isArray(v)) return v as Record<string, unknown>[];
    if (v && typeof v === 'object') return Object.values(v as Record<string, unknown>) as Record<string, unknown>[];
  }
  return [];
}

function detailItemId(d: Record<string, unknown>): string {
  return String(d.item_id ?? d.itemId ?? d.id ?? '').trim();
}

async function loadItemMaster(institutionId: string, ids: string[]): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  if (!ITEMS_TABLE || ids.length === 0) return out;
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
  // One BatchGet per 100 ids, all in parallel: a single round trip for normal work orders.
  await Promise.all(chunks.map(async (chunk) => {
    let keys: Record<string, unknown>[] | undefined = chunk.map((item_id) => ({ institutionId, item_id }));
    for (let attempt = 0; keys && keys.length > 0 && attempt < 5; attempt++) {
      const res = await docClient.send(new BatchGetCommand({ RequestItems: { [ITEMS_TABLE]: { Keys: keys } } }));
      for (const item of (res.Responses?.[ITEMS_TABLE] ?? []) as Record<string, unknown>[]) {
        out.set(String(item.item_id), item);
      }
      keys = res.UnprocessedKeys?.[ITEMS_TABLE]?.Keys as Record<string, unknown>[] | undefined;
    }
  }));
  return out;
}

function pickItemFields(master: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!master) return undefined;
  const picked: Record<string, unknown> = { item_id: master.item_id };
  for (const f of ITEM_FIELDS) if (master[f] !== undefined) picked[f] = master[f];
  return picked;
}

/** Attach `inventory_items` (item master snapshots incl. stock) for each BOQ row and its group components. */
async function enrichWithItemMaster(institutionId: string, rows: Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
  const ids = new Set<string>();
  for (const row of rows) {
    const id = rowItemId(row);
    if (id) ids.add(id);
    for (const d of groupDetails(row)) {
      const did = detailItemId(d);
      if (did) ids.add(did);
    }
  }
  let master: Map<string, Record<string, unknown>>;
  try {
    master = await loadItemMaster(institutionId, [...ids]);
  } catch (err) {
    console.warn('boqs/get: item master enrichment failed', err);
    return rows;
  }
  // Flat list per row (own item + group components); the client merges it into its item cache.
  return rows.map((row) => {
    const ownIds = [rowItemId(row), ...groupDetails(row).map(detailItemId)].filter(Boolean);
    const inventory_items = [...new Set(ownIds)]
      .map((id) => pickItemFields(master.get(id)))
      .filter((v): v is Record<string, unknown> => Boolean(v));
    return inventory_items.length > 0 ? { ...row, inventory_items } : row;
  });
}

const SEARCH_FIELDS = ['boq_id', 'boqNumber', 'woNumber', 'work_order_number', 'itemDescription', 'item_description'];

const HEADERS = HEADERS_JSON;

/** boq_id sort keys may use slashes (UI) or hyphens (seed); try both prefix forms. */
function boqIdPrefixesForWorkOrder(workOrderNumber: string): string[] {
  const wo = workOrderNumber.trim();
  if (!wo) return [];
  const hyphenated = wo.replace(/\//g, '-');
  const keys = wo === hyphenated ? [wo] : [wo, hyphenated];
  const prefixes = new Set<string>();
  for (const key of keys) {
    prefixes.add(`${key}-`);
    prefixes.add(`BOQ-${key}-`);
  }
  return [...prefixes];
}

function parseBoqSlNo(item: Record<string, unknown>): number {
  const raw = item.sl_no ?? item.serialNumber ?? item.slNo;
  if (raw != null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isFinite(n)) return n;
  }
  const boqId = String(item.boq_id ?? item.boqId ?? '').trim();
  const match = boqId.match(/-(\d+)\s*$/);
  if (match) {
    const n = Number(match[1]);
    if (Number.isFinite(n)) return n;
  }
  return Number.POSITIVE_INFINITY;
}

/** Numeric sl_no order (1,2,…9,10) — DynamoDB boq_id order is lexicographic (1,10,11,2…). */
function sortBoqItemsBySlNo(items: Record<string, unknown>[]): Record<string, unknown>[] {
  return [...items].sort((a, b) => {
    const bySl = parseBoqSlNo(a) - parseBoqSlNo(b);
    if (bySl !== 0) return bySl;
    return String(a.boq_id ?? '').localeCompare(String(b.boq_id ?? ''), undefined, {
      numeric: true,
      sensitivity: 'base',
    });
  });
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const boqId = event.pathParameters?.boqId;
    const workOrderNumber = event.pathParameters?.workOrderNumber
      ? decodeURIComponent(event.pathParameters.workOrderNumber)
      : undefined;

    if (institutionId && boqId) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          boq_id: boqId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS,
          body: JSON.stringify({ error: 'BOQ not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);

    // List BOQs for a specific work order — use sort-key prefix (boq_id is the table sort key;
    // begins_with on boq_id must be in KeyConditionExpression, not FilterExpression).
    if (institutionId && workOrderNumber) {
      const queryByPrefix = (prefix: string, exclusiveStartKey?: Record<string, unknown>) =>
        docClient.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'institutionId = :i AND begins_with(boq_id, :woPrefix)',
          ExpressionAttributeValues: {
            ':i': institutionId,
            ':woPrefix': prefix,
          },
          ExclusiveStartKey: exclusiveStartKey,
        }));

      const byId = new Map<string, Record<string, unknown>>();
      const addItems = (rows: Record<string, unknown>[]) => {
        for (const row of rows) {
          const id = String(row.boq_id ?? row.boqId ?? '').trim();
          byId.set(id || JSON.stringify(row), row);
        }
      };

      // Older lines use WO-02-… ids. Newly added lines use BOQ-WO/02-… ids.
      // Keep every prefix match; stopping at the first hit hides the other set.
      for (const prefix of boqIdPrefixesForWorkOrder(workOrderNumber)) {
        let lastKey: Record<string, unknown> | undefined;
        for (;;) {
          const page = await queryByPrefix(prefix, lastKey);
          addItems((page.Items ?? []) as Record<string, unknown>[]);
          lastKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
          if (!lastKey) break;
        }
      }

      let lastKey: Record<string, unknown> | undefined;
      for (;;) {
        const page = await docClient.send(new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'institutionId = :i',
          FilterExpression: 'work_order_number = :wo OR woNumber = :wo',
          ExpressionAttributeValues: {
            ':i': institutionId,
            ':wo': workOrderNumber,
          },
          ExclusiveStartKey: lastKey,
        }));
        addItems((page.Items ?? []) as Record<string, unknown>[]);
        lastKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
        if (!lastKey) break;
      }

      const items = [...byId.values()];

      const sorted = await enrichWithItemMaster(institutionId, sortBoqItemsBySlNo(items));
      // Work-order BOQ lists are small; return the full ordered set (ignore DynamoDB page cursors).
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(sorted, undefined, { ...list, limit: Math.max(list.limit, sorted.length || list.limit) }),
      };
    }

    if (institutionId) {
      const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
      });
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
    });
    return {
      statusCode: 200,
      headers: HEADERS,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    return handleApiError(error, event, 'boqs/get');
  }
};
