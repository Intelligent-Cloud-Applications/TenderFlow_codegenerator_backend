import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase } from '../../../shared/field-schema';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;

const TABLE_NAME = resolveWorkOrdersTable(process.env.ACTIONS_TABLE, process.env.BETA_ACTIONS_TABLE);

const ALLOWED_ACTION_TYPES = [
  "purchase_entry",
  "tata_receipt",
  "stock_entry",
  'create_WO',
  'verify_WO',
  'update_WO',
  'cancel_WO',
  'complete_WO',
  'create_PO',
  'verify_PO',
  'update_PO',
  'cancel_PO',
  'complete_PO',
  'create_item',
  'update_item',
  'delete_item',
  'issue_item',
  'return_item',
  'adjust_item',
  'create_Requisition',
  'update_Requisition',
  'verify_Requisition',
  'cancel_Requisition',
  'create_Reconciliation',
  'update_Reconciliation',
  'verify_Reconciliation',
  'cancel_Reconciliation',
  'create_Issue',
  'update_Issue',
  'cancel_Issue',
  'create_Return',
  'update_Return',
  'cancel_Return',
  'complete_Return',
  'create_group',
  'delete_group',
  'update_group',
  'adjustment_in',
  'adjustment_out',
];

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const actionData = coalesceToSnakeCase(parsed, { deep: true });

    if (!actionData.institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    if (!actionData.action_type) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'action_type is required' }),
      };
    }

    if (!ALLOWED_ACTION_TYPES.includes(String(actionData.action_type))) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ 
          error: 'Invalid action_type',
          message: `action_type must be one of: ${ALLOWED_ACTION_TYPES.join(', ')}`,
          received: actionData.action_type,
        }),
      };
    }

    const action_id = String(actionData.action_id ?? Date.now());
    const now = new Date().toISOString();

    const itemKey = String(actionData.item_id ?? actionData.itemId ?? '').trim();

    const action: Record<string, unknown> = {
      ...actionData,
      institutionId: actionData.institutionId,
      action_id,
      action_type: actionData.action_type,
      created_at: (actionData.created_at as string | undefined) || now,
      updated_at: now,
    };

    // GSI `itemId_Index` partition key is camelCase `itemId`; persisted rows use snake_case `item_id`.
    if (itemKey) {
      action.item_id = itemKey;
      action.itemId = itemKey;
    }

    await docClient.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: action,
    }));

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify(action),
    };
  } catch (error) {
    return handleApiError(error, event, 'actions/create');
  }
};
