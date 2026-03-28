import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.WORK_ORDERS_TABLE 
  : process.env.BETA_WORK_ORDERS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    let workOrderNumber = event.pathParameters?.workOrderNumber;
    if (workOrderNumber) {
      try {
        // Handle double-encoded slashes and other characters
        workOrderNumber = decodeURIComponent(workOrderNumber);
        if (workOrderNumber.includes('%')) {
          workOrderNumber = decodeURIComponent(workOrderNumber);
        }
      } catch (e) {
        console.warn('Failed to fully decode workOrderNumber:', e);
      }
    }

    console.log(institutionId, workOrderNumber);


    if (institutionId && workOrderNumber) {
      // Get single work order using composite key
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { 
          institutionId,
          work_order_number: workOrderNumber,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'Work order not found' }),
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
    } else {
      // Get all work orders
      const result = await docClient.send(new ScanCommand({
        TableName: TABLE_NAME,
      }));

      // Filter by institutionId if provided
      let items = result.Items || [];
      if (institutionId && !workOrderNumber) {
        items = items.filter((item: any) => item.institutionId === institutionId);
      }

      return {
        statusCode: 200,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify(items),
      };
    }
  } catch (error) {
    console.error('Error getting work order:', error);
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
