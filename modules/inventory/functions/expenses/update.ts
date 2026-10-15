import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase } from '../../../shared/field-schema';
import { EXPENSES_TABLE, HEADERS } from './table';

const EDITABLE = [
  'category_id', 'kind', 'category_label', 'reference_no', 'work_order_number',
  'department', 'division', 'cluster_id', 'cluster_name', 'project_name',
  'gross_value', 'base_amount', 'amount', 'gst_amount', 'amount_paid', 'balance_due',
  'description', 'expense_date', 'vendor_name', 'item_name', 'paid_by',
  'reimbursement_status', 'status', 'form_status', 'payment_terms',
  'approved_by', 'approved_date', 'remarks', 'adjustments', 'attachments',
  'source', 'invoice_key', 'invoice_number',
] as const;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const expenseId = event.pathParameters?.expenseId;
    if (!institutionId || !expenseId || !event.body) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'institutionId, expenseId and body are required' }) };
    }

    const existing = await inventoryDocClient.send(new GetCommand({
      TableName: EXPENSES_TABLE!,
      Key: { institutionId, expense_id: expenseId },
    }));
    if (!existing.Item) {
      return { statusCode: 404, headers: HEADERS, body: JSON.stringify({ error: 'Expense not found' }) };
    }

    const data = coalesceToSnakeCase(JSON.parse(event.body) as Record<string, unknown>, { deep: true });
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = { ':updated_at': new Date().toISOString() };
    const sets = ['updated_at = :updated_at'];
    for (const field of EDITABLE) {
      if (data[field] === undefined) continue;
      names[`#${field}`] = field;
      values[`:${field}`] = data[field];
      sets.push(`#${field} = :${field}`);
    }

    const result = await inventoryDocClient.send(new UpdateCommand({
      TableName: EXPENSES_TABLE!,
      Key: { institutionId, expense_id: expenseId },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
      ExpressionAttributeValues: values,
      ReturnValues: 'ALL_NEW',
    }));

    return { statusCode: 200, headers: HEADERS, body: JSON.stringify(result.Attributes) };
  } catch (error) {
    return handleApiError(error, event, 'expenses/update');
  }
};
