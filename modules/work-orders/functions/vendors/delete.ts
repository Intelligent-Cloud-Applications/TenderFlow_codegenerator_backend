import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.VENDORS_TABLE
  : process.env.BETA_VENDORS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId ?? '';
    const vendorId = event.pathParameters?.vendorId ?? '';

    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          vendor_id: vendorId,
        },
      }),
    );

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({ message: 'Vendor deleted successfully' }),
    };
  } catch (error) {
    return handleApiError(error, event, 'vendors/delete');
  }
};

