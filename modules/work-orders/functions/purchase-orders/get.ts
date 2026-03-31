import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.PURCHASE_ORDERS_TABLE
  : process.env.BETA_PURCHASE_ORDERS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    let poNumber = event.pathParameters?.poNumber;
    if (poNumber) {
      try {
        poNumber = decodeURIComponent(poNumber);
        if (poNumber.includes('%')) {
          poNumber = decodeURIComponent(poNumber);
        }
      } catch (e) {
        console.warn('Failed to fully decode poNumber:', e);
      }
    }

    let workOrderNumber = event.queryStringParameters?.work_order_number;
    if (workOrderNumber) {
      try {
        workOrderNumber = decodeURIComponent(workOrderNumber);
        if (workOrderNumber.includes('%')) {
          workOrderNumber = decodeURIComponent(workOrderNumber);
        }
      } catch (e) {
        console.warn('Failed to fully decode workOrderNumber:', e);
      }
    }

    if (institutionId && poNumber) {
      // Get single purchase order
      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME,
          Key: {
            institutionId,
            po_number: poNumber,
          },
        })
      );

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'Purchase order not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify(result.Item),
      };
    } else if (institutionId) {
      // Get all purchase orders for institution
      const result = await docClient.send(
        new QueryCommand({
          TableName: TABLE_NAME,
          KeyConditionExpression: 'institutionId = :institutionId',
          ExpressionAttributeValues: {
            ':institutionId': institutionId,
          },
        })
      );

      let items = result.Items || [];

      // Filter by work_order_number if provided
      if (workOrderNumber) {
        items = items.filter(
          (item: any) => item.work_order_number === workOrderNumber
        );
      }

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify(items),
      };
    } else {
      // Get all purchase orders
      const result = await docClient.send(
        new ScanCommand({
          TableName: TABLE_NAME,
        })
      );

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify(result.Items || []),
      };
    }
  } catch (error) {
    console.error('Error getting purchase order:', error);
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
