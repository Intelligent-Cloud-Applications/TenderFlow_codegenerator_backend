import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const PURCHASE_ORDERS_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_PURCHASE_ORDERS_TABLE 
  : process.env.BETA_TENDERFLOW_PURCHASE_ORDERS_TABLE;

const INVOICES_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_INVOICES_TABLE 
  : process.env.BETA_TENDERFLOW_INVOICES_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const [purchaseOrders, invoices] = await Promise.all([
      docClient.send(new ScanCommand({ TableName: PURCHASE_ORDERS_TABLE })),
      docClient.send(new ScanCommand({ TableName: INVOICES_TABLE })),
    ]);

    const poItems = purchaseOrders.Items || [];
    const invoiceItems = invoices.Items || [];

    const totalPurchaseOrderValue = poItems.reduce((sum: number, po: any) => {
      return sum + (parseFloat(po.totalAmount || po.amount || 0));
    }, 0);

    const totalInvoiceValue = invoiceItems.reduce((sum: number, inv: any) => {
      return sum + (parseFloat(inv.totalAmount || inv.amount || 0));
    }, 0);

    const validatedInvoiceValue = invoiceItems
      .filter((inv: any) => inv.status === 'validated')
      .reduce((sum: number, inv: any) => {
        return sum + (parseFloat(inv.totalAmount || inv.amount || 0));
      }, 0);

    const financialSummary = {
      purchaseOrders: {
        total: poItems.length,
        totalValue: totalPurchaseOrderValue,
        approved: poItems.filter((po: any) => po.status === 'approved').length,
        approvedValue: poItems
          .filter((po: any) => po.status === 'approved')
          .reduce((sum: number, po: any) => sum + (parseFloat(po.totalAmount || po.amount || 0)), 0),
      },
      invoices: {
        total: invoiceItems.length,
        totalValue: totalInvoiceValue,
        validated: invoiceItems.filter((inv: any) => inv.status === 'validated').length,
        validatedValue: validatedInvoiceValue,
        pending: invoiceItems.filter((inv: any) => inv.status === 'pending').length,
      },
      summary: {
        committed: totalPurchaseOrderValue,
        invoiced: totalInvoiceValue,
        validated: validatedInvoiceValue,
        pendingValidation: totalInvoiceValue - validatedInvoiceValue,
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
