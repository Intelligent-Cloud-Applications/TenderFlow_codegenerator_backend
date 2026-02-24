import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.PURCHASE_ORDERS_TABLE
  : process.env.BETA_PURCHASE_ORDERS_TABLE;

const UPDATABLE_KEYS = [
  'work_order_number',
  'vendor_name',
  'contact_number',
  'email',
  'address',
  'gst_number',
  'po_date',
  'expected_delivery_date',
];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const poNumber = event.pathParameters?.poNumber;

    if (!institutionId || !poNumber || !event.body) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          error: 'institutionId, poNumber and request body are required',
        }),
      };
    }

    const updateData = JSON.parse(event.body);

    const updateExpressions: string[] = [];
    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, unknown> = {};

    for (const key of UPDATABLE_KEYS) {
      if (key in updateData) {
        const safe = key.replace(/-/g, '_');
        const attrName = `#${safe}`;
        const attrVal = `:${safe}`;
        updateExpressions.push(`${attrName} = ${attrVal}`);
        expressionAttributeNames[attrName] = key;
        expressionAttributeValues[attrVal] = updateData[key];
      }
    }

    if (updateExpressions.length === 0) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({
          error: `At least one updatable field required: ${UPDATABLE_KEYS.join(', ')}`,
        }),
      };
    }

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    const result = await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          po_number: poNumber,
        },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      })
    );

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    console.error('Error updating purchase order:', error);
    return {
      statusCode: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
