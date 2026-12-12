import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../../shared/api-errors';
import { parseRequiredSingleLoc, readOperationLocation } from '../../../shared/list-params';
import { ACTIONS_TABLE, HEADERS, loadTataReceiptActions } from './shared';

type Row = Record<string, any>;

function respond(statusCode: number, body: unknown): APIGatewayProxyResult {
  return { statusCode, headers: HEADERS, body: JSON.stringify(body) };
}

/** GET /tata-receipts/{institutionId}?loc= : saved vouchers with their lines, newest first. */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = String(event.pathParameters?.institutionId ?? '').trim();
    const locParsed = parseRequiredSingleLoc(event);
    if (!locParsed.ok) return respond(400, { error: locParsed.error });
    if (!institutionId) return respond(400, { error: 'institutionId is required' });
    if (!ACTIONS_TABLE) return respond(500, { error: 'Actions table is not configured' });

    const receipts = new Map<string, Row>();
    for (const row of (await loadTataReceiptActions(institutionId)) as Row[]) {
      if (readOperationLocation(row) !== locParsed.loc) continue;
      const voucherNo = String(row.source_id ?? '').trim();
      const details: Row = row.action_details ?? {};
      let receipt = receipts.get(voucherNo);
      if (!receipt) {
        receipt = {
          voucher_no: voucherNo,
          work_order_number: row.work_order_number ?? '',
          voucher: details.voucher ?? {},
          created_at: row.created_at ?? '',
          items: [],
        };
        receipts.set(voucherNo, receipt);
      }
      receipt.items.push({
        ...(details.line ?? {}),
        line_no: details.line_no ?? 0,
        action_id: row.action_id ?? '',
        qty: Number(row.adjusted_qty ?? details.line?.qty ?? 0),
      });
    }

    const items = Array.from(receipts.values())
      .map((receipt): Row => ({ ...receipt, items: receipt.items.sort((a: Row, b: Row) => a.line_no - b.line_no) }))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

    return respond(200, { items });
  } catch (error) {
    return handleApiError(error, event, 'tata-receipts/list');
  }
};
