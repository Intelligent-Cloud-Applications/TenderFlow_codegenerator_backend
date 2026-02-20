import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const WORK_ORDERS_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_WORK_ORDERS_TABLE 
  : process.env.BETA_TENDERFLOW_WORK_ORDERS_TABLE;

const TASKS_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_TASKS_TABLE 
  : process.env.BETA_TENDERFLOW_TASKS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const workOrderId = event.pathParameters?.workOrderId;

    if (!workOrderId) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'Work order ID is required' }),
      };
    }

    // Get work order
    const workOrder = await docClient.send(new GetCommand({
      TableName: WORK_ORDERS_TABLE,
      Key: { id: workOrderId },
    }));

    if (!workOrder.Item) {
      return {
        statusCode: 404,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'Work order not found' }),
      };
    }

    // Get tasks for this work order
    const tasks = await docClient.send(new QueryCommand({
      TableName: TASKS_TABLE,
      IndexName: 'workOrderId-index',
      KeyConditionExpression: 'workOrderId = :workOrderId',
      ExpressionAttributeValues: {
        ':workOrderId': workOrderId,
      },
    }));

    const taskItems = tasks.Items || [];
    const totalTasks = taskItems.length;
    const completedTasks = taskItems.filter((task: any) => task.status === 'completed').length;
    const progressPercentage = totalTasks > 0 ? (completedTasks / totalTasks) * 100 : 0;

    const progress = {
      workOrderId,
      workOrder: workOrder.Item,
      tasks: {
        total: totalTasks,
        completed: completedTasks,
        inProgress: taskItems.filter((task: any) => task.status === 'in_progress').length,
        pending: taskItems.filter((task: any) => task.status === 'pending').length,
        progressPercentage: Math.round(progressPercentage * 100) / 100,
      },
      taskDetails: taskItems,
    };

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(progress),
    };
  } catch (error) {
    console.error('Error getting work order progress:', error);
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
