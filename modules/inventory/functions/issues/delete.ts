import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { withClusterStatusSync } from '../../cluster-status';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';
import { callerRole, inferIssueType, isSuperAdminRole } from '../../issue-type';
import { deleteChallanAndRestock, removeChallanLedgerRows } from './reverse';
import { resolveIssueKeys } from './params';
import { syncRequisitionIssueStatus } from './requisition-status';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_ISSUE_TABLE
  : process.env.BETA_STOCK_ISSUE_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

const mainHandler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const { institutionId, issueId } = resolveIssueKeys(event);

    if (!institutionId || !issueId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and issueId are required' }),
      };
    }

    const existingRes = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME!,
        Key: { institutionId, issue_id: issueId },
      }),
    );
    const existing = existingRes.Item as Record<string, unknown> | undefined;

    // `reverse_stock` is the Challan Records delete: the server puts the stock back. Other callers
    // (drafts, and the cancel flow that restocks itself) only remove the record.
    const reverseStock = event.queryStringParameters?.reverse_stock === 'true';
    const deletedBy = String(event.queryStringParameters?.action_by ?? '').trim();

    let removedRecord = existing;
    if (reverseStock) {
      if (!isSuperAdminRole(callerRole(event as never))) {
        return { statusCode: 403, headers: HEADERS, body: JSON.stringify({ error: 'Only Super Admin can delete an issue challan.' }) };
      }
      if (!existing) {
        return { statusCode: 404, headers: HEADERS, body: JSON.stringify({ error: 'Issue challan not found' }) };
      }
      const problem = await deleteChallanAndRestock(TABLE_NAME!, institutionId, issueId, existing);
      if (problem) return { statusCode: 409, headers: HEADERS, body: JSON.stringify({ error: problem }) };
    } else {
      const removed = await docClient.send(
        new DeleteCommand({
          TableName: TABLE_NAME!,
          Key: {
            institutionId,
            issue_id: issueId,
          },
          ReturnValues: 'ALL_OLD',
        }),
      );
      removedRecord = removed.Attributes;
    }
    await syncRecordCounter(docClient, institutionId, 'challan', removedRecord, undefined);

    if (ACTIONS_TABLE && existing) {
      const now = new Date().toISOString();
      try {
        await docClient.send(
          new PutCommand({
            TableName: ACTIONS_TABLE,
            Item: {
              institutionId,
              action_id: `${Date.now()}-${randomUUID()}`,
              action_type: 'issue_cancel',
              source_type: inferIssueType(existing),
              source_id: issueId,
              action_status: 'Completed',
              adj_flow: 'reversal',
              details: `Issue challan ${issueId} ${reverseStock ? 'deleted' : 'cancelled'}`,
              ...(deletedBy ? { action_by: deletedBy } : {}),
              action_details: { old_values: existing, time: now },
              created_at: now,
              updated_at: now,
            },
          }),
        );
      } catch (auditErr) {
        console.error('[issues/delete] cancel ledger write failed', auditErr);
      }
    }
    if (reverseStock) await removeChallanLedgerRows(institutionId, issueId);
    try {
      await syncRequisitionIssueStatus(institutionId, removedRecord);
    } catch (statusErr) {
      console.error('[issues/delete] requisition status update failed', statusErr);
    }

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ message: 'Stock issue deleted successfully' }),
    };
  } catch (error) {
    return handleApiError(error, event, 'issues/delete');
  }
};

/** Cluster status follows requisitions and challans. */
export const main = withClusterStatusSync(mainHandler);
