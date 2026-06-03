import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.ACTIONS_TABLE 
  : process.env.BETA_ACTIONS_TABLE;

// Allowed action types
const ALLOWED_ACTION_TYPES = [
  // Purchase Entry actions
  "purchase_entry",
  //stock entry actions
  "stock_entry",
  // Work Order actions
  'create_WO',
  'verify_WO',
  'update_WO',
  'cancel_WO',
  'complete_WO',
  // Purchase Order actions
  'create_PO',
  'verify_PO',
  'update_PO',
  'cancel_PO',
  'complete_PO',
  // Item actions
  'create_item',
  'update_item',
  'delete_item',
  'issue_item',
  'return_item',
  'adjust_item',
  // Requisition actions
  'create_Requisition',
  'update_Requisition',
  'verify_Requisition',
  'cancel_Requisition',
  // Reconciliation actions
  'create_Reconciliation',
  'update_Reconciliation',
  'verify_Reconciliation',
  'cancel_Reconciliation',

  // Issue actions
  'create_Issue',
  'update_Issue',
  'cancel_Issue',


  //return actions
  'create_Return',
  'update_Return',
  'cancel_Return',
  'complete_Return',
  'update_group',
  //adjustment actions
  'adjustment_in',
  'adjustment_out'
];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const actionData = JSON.parse(event.body);
    
    // Validate required fields
    if (!actionData.institutionId) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    if (!actionData.action_type) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'action_type is required' }),
      };
    }

    // Validate action_type against allowed values
    if (!ALLOWED_ACTION_TYPES.includes(actionData.action_type)) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ 
          error: 'Invalid action_type',
          message: `action_type must be one of: ${ALLOWED_ACTION_TYPES.join(', ')}`,
          received: actionData.action_type,
        }),
      };
    }

    // Generate action_id if not provided: Unix epoch time in milliseconds (string for DynamoDB keys / API consistency)
    const action_id = String(Date.now());
    
    const action = {
      institutionId: actionData.institutionId,
      action_id: action_id,
      action_type: actionData.action_type,
      ...actionData, // Include all other fields from frontend
      created_at: actionData.created_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    await docClient.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: action,
    }));

    return {
      statusCode: 201,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(action),
    };
  } catch (error) {
    return handleApiError(error, event, 'actions/create');
  }
};
