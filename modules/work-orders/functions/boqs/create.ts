import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.BOQ_ITEMS_TABLE
  : process.env.BETA_BOQ_ITEMS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

type BoqType = 'supply' | 'service' | 'local_purchase';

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
    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const institutionIdRaw =
      event.queryStringParameters?.institutionId ?? (JSON.parse(event.body)?.institutionId as string | undefined);
    const institutionId = institutionIdRaw ? stripWrappingQuotes(institutionIdRaw) : undefined;

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId (query param) is required' }),
      };
    }

    const boq = JSON.parse(event.body) as {
      boqNumber?: string;
      boqDate?: string;
      woNumber?: string;
      boqType?: BoqType;
      itemId?: string;
      itemDescription?: string;
      qty?: number;
      unit?: string;
      amount?: number;
      groupId?: string;
      groupItemDetails?: unknown;
      [key: string]: unknown;
    };

    if (!boq.boqNumber) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'boqNumber is required' }) };
    }
    if (!boq.woNumber) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'woNumber is required' }) };
    }
    if (!boq.boqType) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'boqType is required' }) };
    }
    const allowedTypes: BoqType[] = ['supply', 'service', 'local_purchase'];
    if (!allowedTypes.includes(boq.boqType)) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: `boqType must be one of: ${allowedTypes.join(', ')}` }),
      };
    }

    const now = new Date().toISOString();
    const item = {
      ...boq,
      institutionId,
      // Keep legacy key for existing consumers, while using boqNumber as the canonical identifier
      boq_id: (boq as any).boq_id ?? boq.boqNumber,
      created_at: (boq as any).created_at ?? now,
      updated_at: now,
    };

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: item,
      })
    );

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'BOQ created successfully',
        data: {
          boqNumber: item.boqNumber,
          boqDate: item.boqDate,
        },
      }),
    };
  } catch (error) {
    console.error('Error creating BOQs:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
