import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'crypto';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase } from '../../../shared/field-schema';
import { EXPENSES_TABLE, HEADERS } from './table';

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'Request body is required' }) };
    }
    const data = coalesceToSnakeCase(JSON.parse(event.body) as Record<string, unknown>, { deep: true });
    const institutionId = String(data.institutionId ?? '').trim();
    if (!institutionId) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'institutionId is required' }) };
    }

    const now = new Date().toISOString();
    const expense_id = String(data.expense_id ?? `EXP-${randomUUID()}`);
    const item = {
      ...data,
      institutionId,
      expense_id,
      status: data.status ?? 'pending',
      form_status: data.form_status ?? 'Draft',
      base_amount: Number(data.base_amount ?? data.amount ?? 0) || 0,
      amount: Number(data.amount ?? data.base_amount ?? 0) || 0,
      gst_amount: Number(data.gst_amount ?? 0) || 0,
      amount_paid: Number(data.amount_paid ?? 0) || 0,
      balance_due: Number(data.balance_due ?? data.amount ?? 0) || 0,
      adjustments: Array.isArray(data.adjustments) ? data.adjustments : [],
      attachments: Array.isArray(data.attachments) ? data.attachments : [],
      created_at: data.created_at ?? now,
      updated_at: now,
    };

    await inventoryDocClient.send(new PutCommand({
      TableName: EXPENSES_TABLE!,
      Item: item,
      ConditionExpression: 'attribute_not_exists(institutionId) AND attribute_not_exists(expense_id)',
    }));

    return { statusCode: 201, headers: HEADERS, body: JSON.stringify(item) };
  } catch (error) {
    return handleApiError(error, event, 'expenses/create');
  }
};
