import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME =
  process.env.STAGE === 'prod' ? process.env.BOQ_ITEMS_TABLE : process.env.BETA_BOQ_ITEMS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionIdRaw =
      event.queryStringParameters?.institutionId ?? event.pathParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripWrappingQuotes(institutionIdRaw) : undefined;

    const boqIdRaw = event.pathParameters?.boqId;
    const boqNumber = boqIdRaw ? decodeURIComponent(boqIdRaw) : undefined;

    if (!institutionId || !boqNumber) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and boqNumber are required' }),
      };
    }

    // Fetch first so we can return boqDate in response
    const existing = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          boq_id: boqNumber,
        },
      })
    );

    await docClient.send(
      new DeleteCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          boq_id: boqNumber,
        },
      })
    );

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'BOQ deleted successfully',
        data: {
          boqNumber,
          boqDate: (existing.Item as any)?.boqDate,
        },
      }),
    };
  } catch (error) {
    console.error('Error deleting BOQ:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};

