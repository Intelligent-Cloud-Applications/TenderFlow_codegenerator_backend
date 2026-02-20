import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const WORK_ORDERS_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_WORK_ORDERS_TABLE 
  : process.env.BETA_TENDERFLOW_WORK_ORDERS_TABLE;

const PURCHASE_ORDERS_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_PURCHASE_ORDERS_TABLE 
  : process.env.BETA_TENDERFLOW_PURCHASE_ORDERS_TABLE;

const INVOICES_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_INVOICES_TABLE 
  : process.env.BETA_TENDERFLOW_INVOICES_TABLE;

const TASKS_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_TASKS_TABLE 
  : process.env.BETA_TENDERFLOW_TASKS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    // Get counts from various tables
    const [workOrders, purchaseOrders, invoices, tasks] = await Promise.all([
      docClient.send(new ScanCommand({ TableName: WORK_ORDERS_TABLE })),
      docClient.send(new ScanCommand({ TableName: PURCHASE_ORDERS_TABLE })),
      docClient.send(new ScanCommand({ TableName: INVOICES_TABLE })),
      docClient.send(new ScanCommand({ TableName: TASKS_TABLE })),
    ]);

    const dashboard = {
      summary: {
        totalWorkOrders: workOrders.Items?.length || 0,
        totalPurchaseOrders: purchaseOrders.Items?.length || 0,
        totalInvoices: invoices.Items?.length || 0,
        totalTasks: tasks.Items?.length || 0,
      },
      workOrders: {
        pending: workOrders.Items?.filter((wo: any) => wo.status === 'pending').length || 0,
        inProgress: workOrders.Items?.filter((wo: any) => wo.status === 'in_progress').length || 0,
        completed: workOrders.Items?.filter((wo: any) => wo.status === 'completed').length || 0,
      },
      purchaseOrders: {
        pending: purchaseOrders.Items?.filter((po: any) => po.status === 'pending').length || 0,
        approved: purchaseOrders.Items?.filter((po: any) => po.status === 'approved').length || 0,
      },
      invoices: {
        pending: invoices.Items?.filter((inv: any) => inv.status === 'pending').length || 0,
        validated: invoices.Items?.filter((inv: any) => inv.status === 'validated').length || 0,
      },
      tasks: {
        pending: tasks.Items?.filter((task: any) => task.status === 'pending').length || 0,
        inProgress: tasks.Items?.filter((task: any) => task.status === 'in_progress').length || 0,
        completed: tasks.Items?.filter((task: any) => task.status === 'completed').length || 0,
      },
    };

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(dashboard),
    };
  } catch (error) {
    console.error('Error getting dashboard:', error);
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
