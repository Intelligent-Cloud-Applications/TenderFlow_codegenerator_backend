import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_RETURN_TABLE
  : process.env.BETA_STOCK_RETURN_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const returnId = event.pathParameters?.returnId;

    if (!institutionId || !returnId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and returnId are required' }),
      };
    }

    const removed = await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME!,
        Key: {
          institutionId,
          return_id: returnId,
        },
        ReturnValues: 'ALL_OLD',
      }),
    );
    await syncRecordCounter(docClient, institutionId, 'return', removed.Attributes, undefined);

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ message: 'Stock return deleted successfully' }),
    };
  } catch (error) {
    return handleApiError(error, event, 'returns/delete');
  }
};
