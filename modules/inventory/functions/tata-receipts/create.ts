import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { buildStoreStockDeltaUpdate } from '../../store-stock-mutation';
import { resolveStoreIdForInstitution } from '../../store-resolution';
import { batchGetItems, resolveWarehouseStockField, runStockUpdateBatches } from '../purchase-entries/create';
import { ACTIONS_TABLE, HEADERS, TATA_RECEIPT_ACTION_TYPE, loadTataReceiptActions } from './shared';

const ITEMS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const text = z.string().trim().default('');
const required = z.string().trim().min(1);
const weight = z.number().min(0).default(0);

const VoucherSchema = z.object({
  voucher_no: required,
  material_document: text,
  document_year: text,
  vendor_code: text,
  vendor_name: text,
  gate_pass_date: required,
  gate_pass_time: text,
  truck_no: text,
  weighing_bridge: text,
  reservation_no: text,
  expected_return_date: text,
  sec_office_desc: text,
  sub_division_desc: text,
  wbs_element: text,
  sending_store: text,
  driver_name: text,
  driver_phone: text,
  checked_by: text,
  gross_weight: weight,
  net_weight: weight,
  tare_weight: weight,
  weighed_date: text,
  gp_created_by: text,
  goods_recipient: text,
  division_desc: text,
  circle_desc: text,
  loading_by: text,
  received_date: text,
  received_by: text,
  received_location: text,
  receiver_mobile: text,
}).strict();

const LineSchema = z.object({
  item_id: required,
  material_code: text,
  material_description: text,
  hsn_code: text,
  /** Display-only receiving store text; stock always goes to store_id. */
  receiving_store: text,
  store_id: required,
  qty: z.number().positive(),
  uom: text,
  material_qty: z.number().min(0).default(0),
  movement_type: text,
  remarks: text,
}).strict();

// Not strict at the top level: the app adds operation location aliases to every write body.
const BodySchema = z.object({
  institutionId: required,
  action_by: text,
  operation_location: text,
  work_order_number: required,
  voucher: VoucherSchema,
  items: z.array(LineSchema).min(1).max(100),
});

function respond(statusCode: number, body: unknown): APIGatewayProxyResult {
  return { statusCode, headers: HEADERS, body: JSON.stringify(body) };
}

/**
 * POST /tata-receipts
 *
 * Records a TATA gate pass voucher: one tata_receipt action per line and
 * inward stock into the receiving store chosen on that line.
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) return respond(400, { error: 'Request body is required' });
    if (!ITEMS_TABLE || !ACTIONS_TABLE) {
      return respond(500, { error: 'Required DynamoDB table environment variables are not configured' });
    }

    const parsed = BodySchema.safeParse(JSON.parse(event.body));
    if (!parsed.success) {
      const message = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      return respond(400, { error: `Invalid TATA receipt: ${message}` });
    }
    const { institutionId, voucher, work_order_number } = parsed.data;
    const warehouseId = parsed.data.operation_location || 'bwp1';

    const wantedVoucher = voucher.voucher_no.toLowerCase();
    const existing = await loadTataReceiptActions(institutionId);
    if (existing.some((row) => String(row.source_id ?? '').trim().toLowerCase() === wantedVoucher)) {
      return respond(409, {
        error: `Gate pass voucher ${voucher.voucher_no} is already recorded.`,
        code: 'DUPLICATE_VOUCHER',
      });
    }

    const lines: z.infer<typeof LineSchema>[] = [];
    for (const line of parsed.data.items) {
      const storeId = (await resolveStoreIdForInstitution(institutionId, { store_id: line.store_id })) || line.store_id;
      lines.push({ ...line, store_id: storeId } as z.infer<typeof LineSchema>);
    }

    const itemsById = await batchGetItems(institutionId, lines.map((line) => line.item_id!));
    const missing = lines.map((line) => line.item_id!).filter((id) => !itemsById.has(id));
    if (missing.length > 0) {
      return respond(404, { error: 'One or more items were not found', missing_item_ids: missing });
    }

    // One stock update writes one store bucket, so an item can only go to one store per voucher.
    const deltaByItem = new Map<string, { storeId: string; qty: number }>();
    for (const line of lines) {
      const current = deltaByItem.get(line.item_id!);
      if (current && current.storeId !== line.store_id) {
        return respond(400, { error: 'The same item cannot be received into two stores on one voucher' });
      }
      deltaByItem.set(line.item_id!, { storeId: line.store_id!, qty: (current?.qty ?? 0) + line.qty! });
    }

    const now = new Date().toISOString();
    const warehouseField = resolveWarehouseStockField(warehouseId);
    const stockUpdates: NonNullable<TransactWriteCommandInput['TransactItems']> = [];
    const newTotalByItem = new Map<string, number>();
    for (const [itemId, { storeId, qty }] of deltaByItem.entries()) {
      const built = buildStoreStockDeltaUpdate({
        item: itemsById.get(itemId)!,
        institutionId,
        itemId,
        warehouseField,
        storeId,
        delta: qty,
        now,
        itemsTable: ITEMS_TABLE,
      });
      stockUpdates.push(built.transactItem);
      newTotalByItem.set(itemId, built.newTotalQty);
    }
    await runStockUpdateBatches(stockUpdates);

    const vendorName = voucher.vendor_name || voucher.sending_store || 'TATA';
    for (const [index, line] of lines.entries()) {
      await inventoryDocClient.send(
        new PutCommand({
          TableName: ACTIONS_TABLE,
          Item: {
            institutionId,
            action_id: `TR-${Date.now()}-${index}-${randomUUID().slice(0, 8)}`,
            action_type: TATA_RECEIPT_ACTION_TYPE,
            source_type: 'receipt',
            source_id: voucher.voucher_no,
            action_status: 'Completed',
            action_by: parsed.data.action_by || 'unknown',
            adj_flow: 'inward',
            adjusted_qty: line.qty,
            item_id: line.item_id,
            itemId: line.item_id,
            store_id: line.store_id,
            operation_location: warehouseId,
            work_order_number,
            details: `TATA receipt against gate pass [${voucher.voucher_no}]`,
            created_at: now,
            updated_at: now,
            action_details: {
              adjusted_qty: line.qty,
              item_id: line.item_id,
              new_total_qty: newTotalByItem.get(line.item_id!) ?? 0,
              store_id: line.store_id,
              warehouse_id: warehouseId,
              remarks: line.remarks,
              work_order_number,
              line_no: index + 1,
              line,
              voucher,
              // Same shape as purchase entries so stock passbook readers work unchanged.
              purchase_details: {
                invoice_number: voucher.voucher_no,
                invoice_date: voucher.gate_pass_date,
                receive_date: voucher.gate_pass_date,
                vendor_name: vendorName,
              },
            },
          },
        }),
      );
    }

    return respond(201, {
      message: 'TATA receipt recorded successfully',
      voucher_no: voucher.voucher_no,
      item_count: lines.length,
    });
  } catch (error) {
    return handleApiError(error, event, 'tata-receipts/create');
  }
};
