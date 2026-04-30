import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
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

    if (!institutionId || !storeId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId, storeId and body are required' }),
      };
    }

    const updateData = JSON.parse(event.body) as Record<string, unknown>;
    const skipped = new Set(['institutionId', 'store_id', 'storeId', 'created_at', 'updated_at']);

    const parts: string[] = [];
    const ean: Record<string, string> = {};
    const eav: Record<string, unknown> = {};

    Object.keys(updateData).forEach((key) => {
      if (skipped.has(key)) return;
      parts.push(`#k_${key} = :v_${key}`);
      ean[`#k_${key}`] = key;
      eav[`:v_${key}`] = updateData[key];
    });

    parts.push('#updated_at = :updated_at');
    ean['#updated_at'] = 'updated_at';
    eav[':updated_at'] = new Date().toISOString();

    if (parts.length === 1) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'No updatable fields in body' }),
      };
    }

    const result = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME!,
        Key: { institutionId, store_id: storeId },
        UpdateExpression: `SET ${parts.join(', ')}`,
        ExpressionAttributeNames: ean,
        ExpressionAttributeValues: eav,
        ReturnValues: 'ALL_NEW',
      }),
    );

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    return handleApiError(error, event, 'stores/update');
  }
};
