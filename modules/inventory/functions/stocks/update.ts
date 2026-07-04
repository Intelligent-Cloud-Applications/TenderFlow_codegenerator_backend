import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import {
  buildUpdateExpressionParts,
  prepareUpdatePayload,
} from '../../../shared/field-schema';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.STOCKS_TABLE 
  : process.env.BETA_STOCKS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const stockId = event.pathParameters?.stockId;

    if (!institutionId || !stockId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId, stock_id and request body are required' }),
      };
    }

    const updateData = prepareUpdatePayload(JSON.parse(event.body) as Record<string, unknown>);

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    const result = await docClient.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { 
        institutionId,
        stock_id: stockId,
      },
      UpdateExpression: `SET ${updateExpressions.join(', ')}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ReturnValues: 'ALL_NEW',
    }));

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    return handleApiError(error, event, 'stocks/update');
  }
};
