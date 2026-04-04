import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const PURCHASE_ORDERS_TABLE = process.env.STAGE === 'prod'
  ? process.env.PURCHASE_ORDERS_TABLE
  : process.env.BETA_PURCHASE_ORDERS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const purchaseOrders = await docClient.send(
      new ScanCommand({ TableName: PURCHASE_ORDERS_TABLE! }),
    );

    const poItems = purchaseOrders.Items || [];

    const totalPurchaseOrderValue = poItems.reduce((sum: number, po: any) => {
      return sum + parseFloat(po.totalAmount || po.amount || 0);
    }, 0);

    const financialSummary = {
      purchaseOrders: {
        total: poItems.length,
        totalValue: totalPurchaseOrderValue,
        approved: poItems.filter((po: any) => po.status === 'approved').length,
        approvedValue: poItems
          .filter((po: any) => po.status === 'approved')
          .reduce((sum: number, po: any) => sum + parseFloat(po.totalAmount || po.amount || 0), 0),
        pending: poItems.filter((po: any) => po.status === 'pending').length,
      },
      summary: {
        committed: totalPurchaseOrderValue,
      },
    };

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(financialSummary),
    };
  } catch (error) {
    console.error('Error getting financial summary:', error);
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
