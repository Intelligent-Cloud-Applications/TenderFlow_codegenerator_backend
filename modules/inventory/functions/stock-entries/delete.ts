import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import {
  ACTIONS_TABLE,
  ITEMS_TABLE,
  applyStockDelta,
  inventoryDocClient,
  loadEditableAction,
  readEntryFacts,
  respond,
  writeAudit,
} from './shared';

/**
 * DELETE /stock-entries/{institutionId}/{actionId}?action_by=&reason=
 *
 * Reverses the stock effect of a manufacture entry, stock adjustment or TATA receipt line,
 * deletes it and writes an audit row so the passbook still shows what happened.
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = decodeURIComponent(event.pathParameters?.institutionId ?? '').trim();
    const actionId = decodeURIComponent(event.pathParameters?.actionId ?? '').trim();
    if (!institutionId || !actionId) return respond(400, { error: 'institutionId and actionId are required' });
    if (!ACTIONS_TABLE || !ITEMS_TABLE) return respond(500, { error: 'Table configuration is missing' });

    const q = event.queryStringParameters ?? {};
    const by = String(q.action_by ?? q.actionBy ?? '').trim();
    const reason = String(q.reason ?? '').trim();

    const loaded = await loadEditableAction(institutionId, actionId);
    if (!loaded.action) return loaded.error;
    const facts = readEntryFacts(loaded.action);

    const now = new Date().toISOString();
    const delta = facts.flow === 'inward' ? -facts.qty : facts.qty;
    const stockError = await applyStockDelta(institutionId, facts, delta, now);
    if (stockError) return stockError;

    await inventoryDocClient.send(
      new DeleteCommand({ TableName: ACTIONS_TABLE, Key: { institutionId, action_id: actionId } }),
    );

    await writeAudit({
      institutionId,
      event: 'deleted',
      facts,
      qtyBefore: facts.qty,
      qtyAfter: 0,
      by,
      reason,
      sourceActionId: actionId,
      now,
    });

    return respond(200, { message: 'Entry deleted', action_id: actionId });
  } catch (error) {
    return handleApiError(error, event, 'stock-entries/delete');
  }
};
