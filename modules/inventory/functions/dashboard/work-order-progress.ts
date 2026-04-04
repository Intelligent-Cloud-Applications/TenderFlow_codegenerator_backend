import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const WORK_ORDERS_TABLE = process.env.STAGE === 'prod'
  ? process.env.WORK_ORDERS_TABLE
  : process.env.BETA_WORK_ORDERS_TABLE;

const ACTIONS_TABLE = process.env.STAGE === 'prod'
  ? process.env.ACTIONS_TABLE
  : process.env.BETA_ACTIONS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const workOrderId = event.pathParameters?.workOrderId;

    if (!workOrderId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Work order ID is required' }),
      };
    }

    const [workOrders, actionsForWo] = await Promise.all([
      docClient.send(
        new ScanCommand({
          TableName: WORK_ORDERS_TABLE!,
          FilterExpression: 'work_order_number = :wo',
          ExpressionAttributeValues: {
            ':wo': workOrderId,
          },
        }),
      ),
      docClient.send(
        new ScanCommand({
          TableName: ACTIONS_TABLE!,
          FilterExpression:
            'work_order_number = :wo OR workOrderId = :wo OR work_order_id = :wo',
          ExpressionAttributeValues: {
            ':wo': workOrderId,
          },
        }),
      ),
    ]);

    const woItems = workOrders.Items || [];
    const workOrder = woItems[0];
    if (!workOrder) {
      return {
        statusCode: 404,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Work order not found' }),
      };
    }

    const taskItems = actionsForWo.Items || [];
    const totalTasks = taskItems.length;
    const completedTasks = taskItems.filter((task: { status?: string }) => task.status === 'completed').length;
    const progressPercentage = totalTasks > 0 ? (completedTasks / totalTasks) * 100 : 0;

    const progress = {
      workOrderId,
      workOrder,
      tasks: {
        total: totalTasks,
        completed: completedTasks,
        inProgress: taskItems.filter((task: { status?: string }) => task.status === 'in_progress').length,
        pending: taskItems.filter((task: { status?: string }) => task.status === 'pending').length,
        progressPercentage: Math.round(progressPercentage * 100) / 100,
      },
      taskDetails: taskItems,
    };

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify(progress),
    };
  } catch (error) {
    console.error('Error getting work order progress:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
