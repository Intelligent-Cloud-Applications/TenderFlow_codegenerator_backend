import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.WORK_ORDERS_TABLE 
  : process.env.BETA_WORK_ORDERS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

type WorkOrderStatus = 'pending' | 'verified' | 'completed' | 'boqPending';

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

    const institutionIdRaw = event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripWrappingQuotes(institutionIdRaw) : undefined;

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId (query param) is required' }),
      };
    }

    const workOrder = JSON.parse(event.body) as {
      deptName?: string;
      division?: string;
      contractorName?: string;
      projectType?: string;
      location?: string;
      blockName?: string;
      scheme?: string;
      woNumber?: string; // Sort Key
      woDate?: string; // Date
      tenderNoticeNumber?: string;
      completionDate?: string; // Date
      tenderValue?: number;
      tenderQuote?: number; // +/- percent
      woValue?: string;
      supportingDocument?: string;
      status?: WorkOrderStatus;
      [key: string]: unknown;
    };
    
    // Validate required fields
    if (!workOrder.woNumber) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'woNumber is required' }),
      };
    }

    if (workOrder.status) {
      const allowed: WorkOrderStatus[] = ['pending', 'verified', 'completed', 'boqPending'];
      if (!allowed.includes(workOrder.status)) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: `status must be one of: ${allowed.join(', ')}` }),
        };
      }
    }
    
    const item = {
      ...workOrder,
      institutionId,
      woNumber: workOrder.woNumber,
      created_at: (workOrder as any).created_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    await docClient.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
    }));

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Work Order created successfully',
        data: {
          woNum: item.woNumber,
          woDate: item.woDate,
        },
      }),
    };
  } catch (error) {
    console.error('Error creating work order:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
