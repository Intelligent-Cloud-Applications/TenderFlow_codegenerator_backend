import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, ScanCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.BOQ_ITEMS_TABLE 
  : process.env.BETA_BOQ_ITEMS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const boqId = event.pathParameters?.boqId;
    // Decode work order number to handle URL-encoded values (e.g., IND/01/001 -> IND%2F01%2F001)
    // Also handles plain numbers (e.g., 12345)
    const workOrderNumber = event.pathParameters?.workOrderNumber 
      ? decodeURIComponent(event.pathParameters.workOrderNumber)
      : undefined;

    if (institutionId && boqId) {
      // Get single BOQ
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: { 
          institutionId,
          boq_id: boqId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'BOQ not found' }),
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
    } else if (institutionId && workOrderNumber) {
      // Get BOQs by work order (filter by work_order_number)
      const result = await docClient.send(new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'institutionId = :institutionId',
        FilterExpression: 'work_order_number = :workOrderNumber',
        ExpressionAttributeValues: {
          ':institutionId': institutionId,
          ':workOrderNumber': workOrderNumber,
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
    } else if (institutionId) {
      // Get all BOQs for institution
      const result = await docClient.send(new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'institutionId = :institutionId',
        ExpressionAttributeValues: {
          ':institutionId': institutionId,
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
    } else {
      // Get all BOQs
      const result = await docClient.send(new ScanCommand({
        TableName: TABLE_NAME,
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
    console.error('Error getting BOQ:', error);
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
