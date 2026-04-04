import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const WORK_ORDERS_TABLE = process.env.STAGE === 'prod'
  ? process.env.WORK_ORDERS_TABLE
  : process.env.BETA_WORK_ORDERS_TABLE;

const PURCHASE_ORDERS_TABLE = process.env.STAGE === 'prod'
  ? process.env.PURCHASE_ORDERS_TABLE
  : process.env.BETA_PURCHASE_ORDERS_TABLE;

const TASKS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const HEADERS_JSON = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

async function loadAllForInstitution(tableName: string, institutionId: string) {
  const items: Record<string, unknown>[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: key,
      }),
    );
    items.push(...(page.Items ?? []));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);
  return items;
}

async function loadAllScan(tableName: string) {
  const items: Record<string, unknown>[] = [];
  let key: Record<string, unknown> | undefined;
  do {
    const page = await docClient.send(
      new ScanCommand({
        TableName: tableName,
        ExclusiveStartKey: key,
      }),
    );
    items.push(...(page.Items ?? []));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);
  return items;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.queryStringParameters?.institutionId;

    const [workOrderItems, purchaseOrderItems, taskItems] = await Promise.all([
      institutionId
        ? loadAllForInstitution(WORK_ORDERS_TABLE!, institutionId)
        : loadAllScan(WORK_ORDERS_TABLE!),
      institutionId
        ? loadAllForInstitution(PURCHASE_ORDERS_TABLE!, institutionId)
        : loadAllScan(PURCHASE_ORDERS_TABLE!),
      institutionId
        ? loadAllForInstitution(TASKS_TABLE!, institutionId)
        : loadAllScan(TASKS_TABLE!),
    ]);

    const dashboard = {
      ...(institutionId && { institutionId }),
      summary: {
        totalWorkOrders: workOrderItems.length,
        totalPurchaseOrders: purchaseOrderItems.length,
        totalActions: taskItems.length,
      },
      workOrders: {
        pending: workOrderItems.filter((wo: any) => wo.status === 'pending').length,
        inProgress: workOrderItems.filter((wo: any) => wo.status === 'in_progress').length,
        completed: workOrderItems.filter((wo: any) => wo.status === 'completed').length,
      },
      purchaseOrders: {
        pending: purchaseOrderItems.filter((po: any) => po.status === 'pending').length,
        approved: purchaseOrderItems.filter((po: any) => po.status === 'approved').length,
      },
      tasks: {
        pending: taskItems.filter((task: any) => task.status === 'pending').length,
        inProgress: taskItems.filter((task: any) => task.status === 'in_progress').length,
        completed: taskItems.filter((task: any) => task.status === 'completed').length,
      },
    };

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify(dashboard),
    };
  } catch (error) {
    console.error('Error getting dashboard:', error);
    return {
      statusCode: 500,
      headers: HEADERS_JSON,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
