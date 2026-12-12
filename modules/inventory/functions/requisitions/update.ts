import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { withClusterStatusSync } from '../../cluster-status';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { applyClusterLink } from '../../cluster-link';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';
import { buildUpdateExpressionParts } from '../../../shared/field-schema';
import { prepareUpdateRecord, validationErrorResponse } from '../../../shared/schemas';
import { resolveRequisitionKeys } from './params';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_REQUISITION_TABLE
  : process.env.BETA_STOCK_REQUISITION_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

const mainHandler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const { institutionId, requisitionId } = resolveRequisitionKeys(event);

    if (!institutionId || !requisitionId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId, requisitionId and body are required' }),
      };
    }

    const prep = prepareUpdateRecord(
      'stock_requisition',
      JSON.parse(event.body) as Record<string, unknown>,
      ['institutionId', 'requisition_id', 'requisitionId'],
    );
    if (!prep.ok) {
      return { ...validationErrorResponse(prep), headers: HEADERS };
    }

    const updateData = prep.data;
    const link = await applyClusterLink(institutionId, updateData);
    if (!link.ok) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: link.error }) };
    }

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    if (updateExpressions.length === 0) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'No valid fields to update' }),
      };
    }

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    const previous = await docClient.send(
      new GetCommand({ TableName: TABLE_NAME!, Key: { institutionId, requisition_id: requisitionId } }),
    );

    const nextStatus = String(updateData.status ?? '').toLowerCase();
    const prevStatus = String(previous.Item?.status ?? '').toLowerCase().replace(/_/g, ' ');
    if (nextStatus.includes('rejected') && prevStatus.includes('issued')) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'An issued or partially issued requisition cannot be rejected.' }),
      };
    }

    const result = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME!,
        Key: {
          institutionId,
          requisition_id: requisitionId,
        },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      }),
    );

    await syncRecordCounter(docClient, institutionId, 'requisition', previous.Item, result.Attributes);

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    return handleApiError(error, event, 'requisitions/update');
  }
};

/** Cluster status follows requisitions and challans. */
export const main = withClusterStatusSync(mainHandler);
