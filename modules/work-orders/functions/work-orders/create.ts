import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import {
  normalizeWorkOrderStatus,
  workOrderStatusErrorMessage,
  type WorkOrderStatus,
} from '../../../shared/work-order-status';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.WORK_ORDERS_TABLE 
  : process.env.BETA_WORK_ORDERS_TABLE;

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
      /** Client-facing id; persisted as DynamoDB sort key `work_order_number`. */
      woNumber?: string;
      work_order_number?: string;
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
    
    const woNum = workOrder.woNumber ?? workOrder.work_order_number;
    if (!woNum) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'woNumber or work_order_number is required' }),
      };
    }

    if (workOrder.status) {
      const normalizedStatus = normalizeWorkOrderStatus(workOrder.status);
      if (!normalizedStatus) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: workOrderStatusErrorMessage() }),
        };
      }
      workOrder.status = normalizedStatus;
    }
    
    const item = {
      ...workOrder,
      institutionId,
      work_order_number: woNum,
      woNumber: woNum,
      created_at: (workOrder as { created_at?: string }).created_at || new Date().toISOString(),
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
          woNum: item.work_order_number,
          woDate: item.woDate,
        },
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/create');
  }
};
