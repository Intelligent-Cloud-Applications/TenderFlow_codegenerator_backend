import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { EXPENSES_TABLE, HEADERS } from './table';

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const expenseId = event.pathParameters?.expenseId;
    if (!institutionId || !expenseId) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'institutionId and expenseId are required' }) };
    }

    await inventoryDocClient.send(new DeleteCommand({
      TableName: EXPENSES_TABLE!,
      Key: { institutionId, expense_id: expenseId },
      ConditionExpression: 'attribute_exists(expense_id)',
    }));

    return { statusCode: 200, headers: HEADERS, body: JSON.stringify({ deleted: true, institutionId, expense_id: expenseId }) };
  } catch (error) {
    return handleApiError(error, event, 'expenses/delete');
  }
};
