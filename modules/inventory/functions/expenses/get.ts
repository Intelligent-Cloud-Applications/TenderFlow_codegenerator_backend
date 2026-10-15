import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { EXPENSES_TABLE, HEADERS } from './table';

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId || event.queryStringParameters?.institutionId;
    const expenseId = event.pathParameters?.expenseId;
    if (!institutionId) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'institutionId is required' }) };
    }

    if (expenseId) {
      const result = await inventoryDocClient.send(new GetCommand({
        TableName: EXPENSES_TABLE!,
        Key: { institutionId, expense_id: expenseId },
      }));
      if (!result.Item) {
        return { statusCode: 404, headers: HEADERS, body: JSON.stringify({ error: 'Expense not found' }) };
      }
      return { statusCode: 200, headers: HEADERS, body: JSON.stringify(result.Item) };
    }

    const items: Record<string, unknown>[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await inventoryDocClient.send(new QueryCommand({
        TableName: EXPENSES_TABLE!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: startKey,
      }));
      items.push(...((page.Items ?? []) as Record<string, unknown>[]));
      startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (startKey);

    items.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')));
    return { statusCode: 200, headers: HEADERS, body: JSON.stringify({ items }) };
  } catch (error) {
    return handleApiError(error, event, 'expenses/get');
  }
};
