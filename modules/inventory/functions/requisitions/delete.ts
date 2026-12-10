import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { withClusterStatusSync } from '../../cluster-status';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';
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

    if (!institutionId || !requisitionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and requisitionId are required' }),
      };
    }

    const removed = await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME!,
        Key: {
          institutionId,
          requisition_id: requisitionId,
        },
        ReturnValues: 'ALL_OLD',
      }),
    );
    await syncRecordCounter(docClient, institutionId, 'requisition', removed.Attributes, undefined);

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ message: 'Requisition deleted successfully' }),
    };
  } catch (error) {
    return handleApiError(error, event, 'requisitions/delete');
  }
};

/** Cluster status follows requisitions and challans. */
export const main = withClusterStatusSync(mainHandler);
