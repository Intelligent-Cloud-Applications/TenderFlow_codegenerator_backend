import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const INVENTORY_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_INVENTORY_TABLE 
  : process.env.BETA_TENDERFLOW_INVENTORY_TABLE;

const STOCKS_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_STOCKS_TABLE 
  : process.env.BETA_TENDERFLOW_STOCKS_TABLE;

const MATERIAL_CONSUMPTION_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_MATERIAL_CONSUMPTION_TABLE 
  : process.env.BETA_TENDERFLOW_MATERIAL_CONSUMPTION_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const [inventory, stockRequisitions, materialConsumption] = await Promise.all([
      docClient.send(new ScanCommand({ TableName: INVENTORY_TABLE })),
      docClient.send(new ScanCommand({ TableName: STOCKS_TABLE })),
      docClient.send(new ScanCommand({ TableName: MATERIAL_CONSUMPTION_TABLE })),
    ]);

    const inventoryItems = inventory.Items || [];
    const requisitions = stockRequisitions.Items || [];
    const consumption = materialConsumption.Items || [];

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
        totalRecords: consumption.length,
        totalConsumed: consumption.reduce((sum: number, item: any) => sum + (item.quantity || 0), 0),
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
