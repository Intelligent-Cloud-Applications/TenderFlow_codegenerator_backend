import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.BILLS_TABLE 
  : process.env.BETA_BILLS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const billNumber = event.pathParameters?.billNumber;
    const workOrderId = event.queryStringParameters?.workOrderId;
    const vendorId = event.queryStringParameters?.vendorId;

    if (institutionId && billNumber) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { 
          institutionId,
          bill_number: billNumber,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'Bill not found' }),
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
      const result = await docClient.send(new ScanCommand({
        TableName: TABLE_NAME,
        FilterExpression: 
          (workOrderId ? 'work_order_id = :workOrderId' : '') +
          (vendorId ? (workOrderId ? ' AND vendor_id = :vendorId' : 'vendor_id = :vendorId') : ''),
        ExpressionAttributeValues: {
          ...(workOrderId && { ':workOrderId': workOrderId }),
          ...(vendorId && { ':vendorId': vendorId }),
        },
      }));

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
    console.error('Error getting bill:', error);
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
