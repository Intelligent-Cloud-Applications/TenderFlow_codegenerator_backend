import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { HEADERS_JSON } from '../../../shared/list-params';
import {
  buildUpdateExpressionParts,
  prepareUpdatePayload,
} from '../../../shared/field-schema';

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

    const updateData = prepareUpdatePayload(JSON.parse(event.body) as Record<string, unknown>);

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    if (updateExpressions.length === 0) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'No updatable fields in body' }),
      };
    }

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    const result = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME!,
        Key: { institutionId, store_id: storeId },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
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
