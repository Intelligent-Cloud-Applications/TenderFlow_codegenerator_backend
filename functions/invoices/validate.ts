import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_INVOICES_TABLE 
  : process.env.BETA_TENDERFLOW_INVOICES_TABLE;

const PURCHASE_ORDERS_TABLE = process.env.STAGE === 'prod' 
  ? process.env.TENDERFLOW_PURCHASE_ORDERS_TABLE 
  : process.env.BETA_TENDERFLOW_PURCHASE_ORDERS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const id = event.pathParameters?.id;

    if (!id) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'Invoice ID is required' }),
      };
    }

    // Get invoice
    const invoiceResult = await docClient.send(new GetCommand({
      TableName: TABLE_NAME,
      Key: { id },
    }));

    if (!invoiceResult.Item) {
      return {
        statusCode: 404,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'Invoice not found' }),
      };
    }

    const invoice = invoiceResult.Item;

    // Validate against purchase order if exists
    if (invoice.purchaseOrderId) {
      const poResult = await docClient.send(new GetCommand({
        TableName: PURCHASE_ORDERS_TABLE,
        Key: { id: invoice.purchaseOrderId },
      }));

      if (poResult.Item) {
        // Add validation logic here (e.g., check amounts, quantities, etc.)
        const isValid = true; // Placeholder for actual validation logic
        const validationNotes = isValid ? 'Invoice validated successfully' : 'Invoice validation failed';

        const result = await docClient.send(new UpdateCommand({
          TableName: TABLE_NAME,
          Key: { id },
          UpdateExpression: 'SET #status = :status, #validatedAt = :validatedAt, #validationNotes = :validationNotes, #updatedAt = :updatedAt',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#validatedAt': 'validatedAt',
            '#validationNotes': 'validationNotes',
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: {
            ':status': isValid ? 'validated' : 'rejected',
            ':validatedAt': new Date().toISOString(),
            ':validationNotes': validationNotes,
            ':updatedAt': new Date().toISOString(),
          },
          ReturnValues: 'ALL_NEW',
        }));

        return {
          statusCode: 200,
          headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
          },
          body: JSON.stringify(result.Attributes),
        };
      }
    }

    // If no purchase order, just mark as validated
    const result = await docClient.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { id },
      UpdateExpression: 'SET #status = :status, #validatedAt = :validatedAt, #updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#status': 'status',
        '#validatedAt': 'validatedAt',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':status': 'validated',
        ':validatedAt': new Date().toISOString(),
        ':updatedAt': new Date().toISOString(),
      },
      ReturnValues: 'ALL_NEW',
    }));

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(result.Attributes),
    };
  } catch (error) {
    console.error('Error validating invoice:', error);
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
