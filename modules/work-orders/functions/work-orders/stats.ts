import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { HEADERS_JSON } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;

const REQUISITIONS_TABLE_NAME =
  process.env.STAGE === 'prod'
    ? process.env.STOCK_REQUISITION_TABLE
    : process.env.BETA_STOCK_REQUISITION_TABLE || process.env.STOCK_REQUISITION_TABLE;

const STOCK_ISSUE_TABLE_NAME =
  process.env.STAGE === 'prod'
    ? process.env.STOCK_ISSUE_TABLE
    : process.env.BETA_STOCK_ISSUE_TABLE || process.env.STOCK_ISSUE_TABLE;

const STOCK_RETURN_TABLE_NAME =
  process.env.STAGE === 'prod'
    ? process.env.STOCK_RETURN_TABLE
    : process.env.BETA_STOCK_RETURN_TABLE || process.env.STOCK_RETURN_TABLE;

const ACTIONS_TABLE_NAME = resolveWorkOrdersTable(
  process.env.ACTIONS_TABLE,
  process.env.BETA_ACTIONS_TABLE,
);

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

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const rawInstitutionId = event.pathParameters?.institutionId;
    const rawWorkOrderNumber = event.pathParameters?.workOrderNumber;

    if (!rawInstitutionId || !rawWorkOrderNumber) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'Missing institutionId or workOrderNumber in path parameters' }),
      };
    }

    const institutionId = stripWrappingQuotes(decodeURIComponent(rawInstitutionId));
    const workOrderNumber = stripWrappingQuotes(decodeURIComponent(rawWorkOrderNumber));
    const normalizedWo = workOrderNumber.toLowerCase().trim();

    const reqNumbers = new Set<string>();
    const challanNumbers = new Set<string>();
    const returnNumbers = new Set<string>();

    // 1. Fetch Requisitions matching this work order
    if (REQUISITIONS_TABLE_NAME) {
      let lastEvaluatedKey: Record<string, unknown> | undefined;
      do {
        const queryParams: ConstructorParameters<typeof QueryCommand>[0] = {
          TableName: REQUISITIONS_TABLE_NAME,
          KeyConditionExpression: 'institutionId = :inst',
          FilterExpression: 'linked_work_order = :wo OR work_order_number = :wo OR work_order_no = :wo',
          ExpressionAttributeValues: {
            ':inst': institutionId,
            ':wo': workOrderNumber,
          },
          ExclusiveStartKey: lastEvaluatedKey,
        };

        const result = await docClient.send(new QueryCommand(queryParams));
        const items = result.Items ?? [];

        for (const item of items) {
          const reqNum = String(item.requisition_number || item.requisition_id || '').trim();
          if (reqNum && reqNum !== '—' && reqNum !== '-') {
            reqNumbers.add(reqNum);
          }
        }
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);
    }

    // 2. Fetch Issue Challans matching this work order directly from stock_issue table
    if (STOCK_ISSUE_TABLE_NAME) {
      let lastEvaluatedKey: Record<string, unknown> | undefined;
      do {
        const queryParams: ConstructorParameters<typeof QueryCommand>[0] = {
          TableName: STOCK_ISSUE_TABLE_NAME,
          KeyConditionExpression: 'institutionId = :inst',
          FilterExpression: 'work_order_number = :wo OR work_order_no = :wo OR linked_work_order = :wo OR group_work_order_no = :wo',
          ExpressionAttributeValues: {
            ':inst': institutionId,
            ':wo': workOrderNumber,
          },
          ExclusiveStartKey: lastEvaluatedKey,
        };

        const result = await docClient.send(new QueryCommand(queryParams));
        const items = result.Items ?? [];

        for (const item of items) {
          // Exclude drafts if is_draft is true
          if (item.is_draft === true) continue;
          const status = String(item.status || '').toLowerCase().trim();
          if (status === 'draft') continue;

          const challanNo = String(item.challan_no || item.challan_id || item.issue_id || '').trim();
          if (challanNo && challanNo !== '—' && challanNo !== '-') {
            challanNumbers.add(challanNo);
          }
        }
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);
    }

    // 3. Fetch Stock Returns matching this work order directly from stock_return table
    if (STOCK_RETURN_TABLE_NAME) {
      let lastEvaluatedKey: Record<string, unknown> | undefined;
      do {
        const queryParams: ConstructorParameters<typeof QueryCommand>[0] = {
          TableName: STOCK_RETURN_TABLE_NAME,
          KeyConditionExpression: 'institutionId = :inst',
          FilterExpression: 'work_order_number = :wo OR work_order_no = :wo OR linked_work_order = :wo',
          ExpressionAttributeValues: {
            ':inst': institutionId,
            ':wo': workOrderNumber,
          },
          ExclusiveStartKey: lastEvaluatedKey,
        };

        const result = await docClient.send(new QueryCommand(queryParams));
        const items = result.Items ?? [];

        for (const item of items) {
          const status = String(item.status || '').toLowerCase().trim();
          if (status === 'draft') continue;

          const returnNo = String(item.return_id || item.challan_number || '').trim();
          if (returnNo && returnNo !== '—' && returnNo !== '-') {
            returnNumbers.add(returnNo);
          }
        }
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);
    }

    // 4. Also check ACTIONS table for any additional created records
    if (ACTIONS_TABLE_NAME) {
      let lastEvaluatedKey: Record<string, unknown> | undefined;
      do {
        let result;
        try {
          result = await docClient.send(
            new QueryCommand({
              TableName: ACTIONS_TABLE_NAME,
              IndexName: 'work_order_id',
              KeyConditionExpression: 'work_order_id = :wo',
              FilterExpression: 'institutionId = :inst',
              ExpressionAttributeValues: {
                ':wo': workOrderNumber,
                ':inst': institutionId,
              },
              ExclusiveStartKey: lastEvaluatedKey,
            }),
          );
        } catch {
          result = await docClient.send(
            new QueryCommand({
              TableName: ACTIONS_TABLE_NAME,
              KeyConditionExpression: 'institutionId = :inst',
              ExclusiveStartKey: lastEvaluatedKey,
              ExpressionAttributeValues: {
                ':inst': institutionId,
              },
            }),
          );
        }

        const items = result.Items ?? [];
        for (const a of items) {
          let details = (a.action_details || a.actionDetails || {}) as Record<string, unknown>;
          if (typeof details === 'string') {
            try {
              details = JSON.parse(details);
            } catch {
              details = {};
            }
          }

          const possibleKeys = [
            details.workOrderNumber,
            details.work_order_number,
            details.work_order_no,
            details.workOrderNo,
            details.workOrderPoNo,
            details.wo_no,
            details.linked_work_order,
            a.work_order_number,
            a.work_order_no,
            a.workOrderNumber,
            a.workOrderNo,
            a.work_order_id,
            a.linked_work_order,
            details.linked_wo,
          ];
          const matchesWo = possibleKeys.some(
            (k) => k && String(k).trim().toLowerCase() === normalizedWo,
          );
          if (!matchesWo) continue;

          const actionType = String(a.action_type || '');
          if (
            actionType === 'create_Requisition' ||
            actionType === 'verify_Requisition' ||
            actionType === 'update_Requisition'
          ) {
            const reqNo = String(
              details.requisition_number ||
                details.requisition_id ||
                a.requisition_number ||
                a.requisition_id ||
                '',
            ).trim();
            if (reqNo && reqNo !== '—' && reqNo !== '-') reqNumbers.add(reqNo);
          } else if (actionType === 'create_Issue') {
            const challanNo = String(
              details.challan_id ||
                details.challan_no ||
                details.challan_number ||
                a.challan_id ||
                a.challan_number ||
                '',
            ).trim();
            if (challanNo && challanNo !== '—' && challanNo !== '-') challanNumbers.add(challanNo);
          } else if (
            actionType === 'create_Return' ||
            (actionType === 'create_Reconciliation' && details.reconciliation_type === 'return')
          ) {
            const retNo = String(
              details.return_id ||
                details.challan_number ||
                a.return_id ||
                a.challan_number ||
                '',
            ).trim();
            if (retNo && retNo !== '—' && retNo !== '-') returnNumbers.add(retNo);
          }
        }

        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);
    }

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        workOrderNumber,
        requisitions: reqNumbers.size,
        challans: challanNumbers.size,
        returns: returnNumbers.size,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/stats');
  }
};
