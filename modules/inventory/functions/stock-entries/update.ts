import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { handleApiError } from '../../../shared/api-errors';
import { callerRole, isSuperAdminRole } from '../../issue-type';
import {
  ACTIONS_TABLE,
  ITEMS_TABLE,
  applyStockDelta,
  asRecord,
  inventoryDocClient,
  loadEditableAction,
  readEntryFacts,
  respond,
  writeAudit,
} from './shared';

const BodySchema = z.object({
  qty: z.number().positive(),
  remarks: z.string().trim().optional(),
  reason: z.string().trim().default(''),
  action_by: z.string().trim().default(''),
}).passthrough();

/**
 * PUT /stock-entries/{institutionId}/{actionId}
 *
 * Changes the quantity (and remarks) of a manufacture entry, stock adjustment or TATA receipt line,
 * moves store stock by the difference and writes an audit row.
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = decodeURIComponent(event.pathParameters?.institutionId ?? '').trim();
    const actionId = decodeURIComponent(event.pathParameters?.actionId ?? '').trim();
    if (!institutionId || !actionId || !event.body) {
      return respond(400, { error: 'institutionId, actionId and body are required' });
    }
    if (!ACTIONS_TABLE || !ITEMS_TABLE) return respond(500, { error: 'Table configuration is missing' });

    const parsed = BodySchema.safeParse(JSON.parse(event.body));
    if (!parsed.success) {
      return respond(400, { error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    }
    const { qty: newQty, remarks, reason, action_by } = parsed.data;

    const loaded = await loadEditableAction(institutionId, actionId);
    if (!loaded.action) return loaded.error;
    const action = loaded.action;
    // Super Admin can always edit; everyone else only within 24 hours of creation.
    if (!isSuperAdminRole(callerRole(event as never))) {
      const createdMs = Date.parse(String(action.created_at ?? ''));
      if (!Number.isFinite(createdMs) || Date.now() - createdMs > 24 * 60 * 60 * 1000) {
        return respond(403, { error: 'A stock receipt can be edited only within 24 hours of creation (Super Admin can always edit).' });
      }
    }
    const facts = readEntryFacts(action);
    const oldQty = facts.qty;
    if (newQty === oldQty && remarks === undefined) return respond(400, { error: 'Nothing changed' });

    const now = new Date().toISOString();
    // Inward entries add stock, outward ones remove it, so a bigger quantity moves stock the same way.
    const diff = newQty - oldQty;
    const delta = facts.flow === 'inward' ? diff : -diff;
    const stockError = await applyStockDelta(institutionId, facts, delta, now);
    if (stockError) return stockError;

    const details = asRecord(action.action_details ?? action.actionDetails);
    const nextDetails: Record<string, unknown> = { ...details, adjusted_qty: newQty, adjQty: newQty };
    if (typeof details.new_total_qty === 'number') nextDetails.new_total_qty = details.new_total_qty + delta;
    if (details.line && typeof details.line === 'object') {
      nextDetails.line = { ...(details.line as Record<string, unknown>), qty: newQty, ...(remarks !== undefined ? { remarks } : {}) };
    }
    if (remarks !== undefined) {
      nextDetails.remarks = remarks;
      if (facts.actionType === 'adjust_item') nextDetails.reason = remarks;
    }

    await inventoryDocClient.send(
      new UpdateCommand({
        TableName: ACTIONS_TABLE,
        Key: { institutionId, action_id: actionId },
        UpdateExpression: 'SET adjusted_qty = :q, adj_qty = :q, action_details = :d, updated_at = :now',
        ExpressionAttributeValues: { ':q': newQty, ':d': nextDetails, ':now': now },
      }),
    );

    await writeAudit({
      institutionId,
      event: 'edited',
      facts,
      qtyBefore: oldQty,
      qtyAfter: newQty,
      by: action_by,
      reason,
      sourceActionId: actionId,
      now,
    });

    return respond(200, { message: 'Entry updated', action_id: actionId, qty_before: oldQty, qty_after: newQty });
  } catch (error) {
    return handleApiError(error, event, 'stock-entries/update');
  }
};
