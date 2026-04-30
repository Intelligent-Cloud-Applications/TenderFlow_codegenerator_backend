import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { HEADERS_JSON } from '../../../shared/list-params';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STORE_MANAGEMENT_TABLE
  : process.env.BETA_STORE_MANAGEMENT_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId
      ? decodeURIComponent(event.pathParameters.institutionId)
      : undefined;
    const storeId = event.pathParameters?.storeId
      ? decodeURIComponent(event.pathParameters.storeId)
      : undefined;

    if (!institutionId || !storeId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId and storeId are required' }),
      };
    }

    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME!,
        Key: { institutionId, store_id: storeId },
      }),
    );

    return {
      statusCode: 204,
      headers: HEADERS_JSON,
      body: '',
    };
  } catch (error) {
    return handleApiError(error, event, 'stores/delete');
  }
};
