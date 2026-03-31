import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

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
    const rawInstitutionId =
      event.pathParameters?.institutionId ?? event.queryStringParameters?.institutionId;
    const rawWorkOrderNumber =
      event.pathParameters?.workOrderNumber ??
      event.queryStringParameters?.workOrderNumber ??
      event.queryStringParameters?.woNumber;

    let institutionId: string | undefined;
    let workOrderNumber: string | undefined;
    try {
      institutionId = rawInstitutionId
        ? stripWrappingQuotes(decodeURIComponent(rawInstitutionId))
        : undefined;
      workOrderNumber = rawWorkOrderNumber
        ? stripWrappingQuotes(decodeURIComponent(rawWorkOrderNumber))
        : undefined;
    } catch {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Invalid URL-encoded path parameters' }),
      };
    }

    if (!institutionId || !workOrderNumber) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and woNumber are required' }),
      };
    }

    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const updateData = JSON.parse(event.body) as {
      status?: WorkOrderStatus;
      [key: string]: unknown;
    };

    if (updateData.status) {
      const allowed: WorkOrderStatus[] = ['pending', 'verified', 'completed', 'boqPending'];
      if (!allowed.includes(updateData.status)) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: `status must be one of: ${allowed.join(', ')}` }),
        };
      }
    }
    
    // Build update expression
    const updateExpressions: string[] = [];
    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, any> = {};

    Object.keys(updateData).forEach((key) => {
      if (
        key !== 'id' &&
        key !== 'createdAt' &&
        key !== 'institutionId' &&
        key !== 'woNumber' &&
        key !== 'workOrderNumber' &&
        key !== 'created_at' &&
        key !== 'updated_at'
      ) {
        updateExpressions.push(`#${key} = :${key}`);
        expressionAttributeNames[`#${key}`] = key;
        expressionAttributeValues[`:${key}`] = updateData[key];
      }
    });

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    const result = await docClient.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { 
        institutionId,
        woNumber: workOrderNumber,
      },
      UpdateExpression: `SET ${updateExpressions.join(', ')}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ReturnValues: 'ALL_NEW',
    }));

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'Work Order updated successfully',
        data: {
          woNumber: workOrderNumber,
          woDate: (result.Attributes as any)?.woDate,
        },
      }),
    };
  } catch (error) {
    console.error('Error updating work order:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
