import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import {
  formatOffsetListResponse,
  HEADERS_JSON,
  parseListQuery,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { queryAllByInstitution } from '../../../shared/institution-query';
import {
  buildStockLookupFromInventory,
  computeWorkOrderPoNeeds,
  type WorkOrderPoNeed,
} from '../../../shared/purchase-order-needs';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;

/** Page size for work-order shortage list. */
const PO_NEEDS_PAGE_LIMIT = 30;

const WORK_ORDERS_TABLE = resolveWorkOrdersTable(
  process.env.WORK_ORDERS_TABLE,
  process.env.BETA_WORK_ORDERS_TABLE,
);
const BOQ_TABLE = resolveWorkOrdersTable(process.env.BOQ_ITEMS_TABLE, process.env.BETA_BOQ_ITEMS_TABLE);
const PO_TABLE = resolveWorkOrdersTable(
  process.env.PURCHASE_ORDERS_TABLE,
  process.env.BETA_PURCHASE_ORDERS_TABLE,
);
const ITEMS_TABLE = resolveWorkOrdersTable(process.env.ITEMS_TABLE, process.env.BETA_ITEMS_TABLE);
const STORES_TABLE = resolveWorkOrdersTable(
  process.env.STORE_MANAGEMENT_TABLE,
  process.env.BETA_STORE_MANAGEMENT_TABLE,
);

function filterNeedsBySearch(needs: WorkOrderPoNeed[], search?: string): WorkOrderPoNeed[] {
  const q = String(search || '')
    .trim()
    .toLowerCase();
  if (!q) return needs;
  return needs.filter((entry) => {
    if (entry.workOrderNumber.toLowerCase().includes(q)) return true;
    if (entry.departmentName.toLowerCase().includes(q)) return true;
    if (entry.division.toLowerCase().includes(q)) return true;
    if (entry.status.toLowerCase().includes(q)) return true;
    return entry.shortageItems.some(
      (item) =>
        item.description.toLowerCase().includes(q) ||
        String(item.item_id || '')
          .toLowerCase()
          .includes(q),
    );
  });
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId =
      event.pathParameters?.institutionId || event.queryStringParameters?.institutionId || '';
    if (!institutionId.trim()) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const qs = event.queryStringParameters ?? {};
    const warehouseId = String(qs.warehouseId || qs.warehouse || qs.loc || '')
      .trim()
      .toLowerCase();

    const list = parseListQuery(event);
    list.limit = Math.min(Math.max(1, list.limit || PO_NEEDS_PAGE_LIMIT), PO_NEEDS_PAGE_LIMIT);

    if (!WORK_ORDERS_TABLE || !BOQ_TABLE || !PO_TABLE || !ITEMS_TABLE) {
      return {
        statusCode: 500,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'Required table environment variables are missing' }),
      };
    }

    const [workOrders, boqItems, purchaseOrders, items, stores] = await Promise.all([
      queryAllByInstitution(docClient, WORK_ORDERS_TABLE, institutionId),
      queryAllByInstitution(docClient, BOQ_TABLE, institutionId),
      queryAllByInstitution(docClient, PO_TABLE, institutionId),
      queryAllByInstitution(docClient, ITEMS_TABLE, institutionId),
      STORES_TABLE
        ? queryAllByInstitution(docClient, STORES_TABLE, institutionId).catch(() => [])
        : Promise.resolve([]),
    ]);

    const stockLookup = buildStockLookupFromInventory(items, stores, warehouseId || undefined);
    const allNeeds = filterNeedsBySearch(
      computeWorkOrderPoNeeds({
        workOrders,
        boqItems,
        purchaseOrders,
        stockLookup,
      }),
      list.search,
    );

    const pageBody = JSON.parse(formatOffsetListResponse(allNeeds, list)) as Record<string, unknown>;
    if (warehouseId) pageBody.warehouseId = warehouseId;

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(pageBody),
    };
  } catch (error) {
    return handleApiError(error, event, 'purchase-orders/list-needs');
  }
};
