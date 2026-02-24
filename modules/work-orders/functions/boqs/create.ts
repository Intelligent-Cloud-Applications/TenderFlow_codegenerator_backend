import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, BatchWriteCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.BOQ_ITEMS_TABLE
  : process.env.BETA_BOQ_ITEMS_TABLE;

const BATCH_SIZE = 25;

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

    const parsed = JSON.parse(event.body);
    const boqs: any[] = Array.isArray(parsed) ? parsed : (parsed.boqs || [parsed]);

    if (boqs.length === 0) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'At least one BOQ is required. Send array or { boqs: [...] }' }),
      };
    }

    const now = new Date().toISOString();
    const created: any[] = [];

    for (let idx = 0; idx < boqs.length; idx++) {
      const boq = boqs[idx];
      if (!boq?.institutionId) {
        return {
          statusCode: 400,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify({ error: 'institutionId is required for each BOQ' }),
        };
      }

      const boqId = boq.boq_id || `BOQ-${Date.now()}-${idx}-${Math.random().toString(36).substr(2, 9)}`;
      const item = {
        ...boq,
        institutionId: boq.institutionId,
        boq_id: boqId,
        created_at: boq.created_at || now,
        updated_at: now,
      };
      created.push(item);
    }

    for (let i = 0; i < created.length; i += BATCH_SIZE) {
      const chunk = created.slice(i, i + BATCH_SIZE);
      await docClient.send(
        new BatchWriteCommand({
          RequestItems: {
            [TABLE_NAME!]: chunk.map((item) => ({
              PutRequest: { Item: item },
            })),
          },
        })
      );
    }

    return {
      statusCode: 201,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify({
        created: created.length,
        boqs: created,
      }),
    };
  } catch (error) {
    console.error('Error creating BOQs:', error);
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
