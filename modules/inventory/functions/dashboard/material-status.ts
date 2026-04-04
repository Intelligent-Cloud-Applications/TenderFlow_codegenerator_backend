import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const ITEMS_TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

const STOCKS_TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCKS_TABLE
  : process.env.BETA_STOCKS_TABLE;

const STOCK_REQUISITION_TABLE = process.env.STAGE === 'prod'
  ? process.env.STOCK_REQUISITION_TABLE
  : process.env.BETA_STOCK_REQUISITION_TABLE;

const RECONCILIATION_TABLE = process.env.STAGE === 'prod'
  ? process.env.RECONCILIATION_TABLE
  : process.env.BETA_RECONCILIATION_TABLE;

const STOCK_ISSUE_TABLE = process.env.STAGE === 'prod'
  ? process.env.STOCK_ISSUE_TABLE
  : process.env.BETA_STOCK_ISSUE_TABLE;

const STOCK_RETURN_TABLE = process.env.STAGE === 'prod'
  ? process.env.STOCK_RETURN_TABLE
  : process.env.BETA_STOCK_RETURN_TABLE;

const STOCK_ADJUSTMENT_TABLE = process.env.STAGE === 'prod'
  ? process.env.STOCK_ADJUSTMENT_TABLE
  : process.env.BETA_STOCK_ADJUSTMENT_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const [
      inventory,
      stocksScan,
      requisitionsScan,
      reconciliationScan,
      issuesScan,
      returnsScan,
      adjustmentsScan,
    ] = await Promise.all([
      docClient.send(new ScanCommand({ TableName: ITEMS_TABLE_NAME! })),
      docClient.send(new ScanCommand({ TableName: STOCKS_TABLE_NAME! })),
      docClient.send(new ScanCommand({ TableName: STOCK_REQUISITION_TABLE! })),
      docClient.send(new ScanCommand({ TableName: RECONCILIATION_TABLE! })),
      docClient.send(new ScanCommand({ TableName: STOCK_ISSUE_TABLE! })),
      docClient.send(new ScanCommand({ TableName: STOCK_RETURN_TABLE! })),
      docClient.send(new ScanCommand({ TableName: STOCK_ADJUSTMENT_TABLE! })),
    ]);

    const inventoryItems = inventory.Items || [];
    const stockRows = stocksScan.Items || [];
    const requisitions = requisitionsScan.Items || [];
    const reconciliations = reconciliationScan.Items || [];
    const issues = issuesScan.Items || [];
    const returns = returnsScan.Items || [];
    const adjustments = adjustmentsScan.Items || [];

    const materialStatus = {
      inventory: {
        totalItems: inventoryItems.length,
        lowStock: inventoryItems.filter((item: any) => (item.quantity || 0) < (item.minQuantity || 0)).length,
        items: inventoryItems.map((item: any) => ({
          id: item.id,
          name: item.name,
          quantity: item.quantity || 0,
          minQuantity: item.minQuantity || 0,
          status: (item.quantity || 0) < (item.minQuantity || 0) ? 'low' : 'adequate',
        })),
      },
      requisitions: {
        total: requisitions.length,
        pending: requisitions.filter((req: any) => req.status === 'pending').length,
        approved: requisitions.filter((req: any) => req.status === 'approved').length,
        issued: requisitions.filter((req: any) => req.status === 'issued').length,
      },
      consumption: {
        totalRecords: stockRows.length,
        totalConsumed: stockRows.reduce((sum: number, item: any) => sum + (item.quantity || 0), 0),
      },
      stockOperations: {
        reconciliation: {
          total: reconciliations.length,
          pending: reconciliations.filter((r: any) => r.status === 'pending').length,
        },
        issue: {
          total: issues.length,
          pending: issues.filter((r: any) => r.status === 'pending').length,
        },
        return: {
          total: returns.length,
          pending: returns.filter((r: any) => r.status === 'pending').length,
        },
        adjustment: {
          total: adjustments.length,
          pending: adjustments.filter((r: any) => r.status === 'pending').length,
        },
      },
    };

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(materialStatus),
    };
  } catch (error) {
    console.error('Error getting material status:', error);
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
