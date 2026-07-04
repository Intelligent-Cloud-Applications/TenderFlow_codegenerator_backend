import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { coalesceToSnakeCase, pickCoalesced } from '../../../shared/field-schema';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.STOCKS_TABLE 
  : process.env.BETA_STOCKS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const stock = coalesceToSnakeCase(parsed);

    const institutionId = stock.institutionId;
    const stock_id = String(pickCoalesced(parsed, 'stock_id') ?? '').trim();
    const product_id = String(pickCoalesced(parsed, 'product_id') ?? '').trim();

    if (!institutionId || !stock_id || !product_id) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId, stock_id and product_id are required' }),
      };
    }

    const item = {
      institutionId,
      stock_id,
      product_id,
      quantity: stock.quantity ?? 0,
      added_by: stock.added_by,
      verified_by: stock.verified_by,
    };

    await docClient.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
    }));

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify(item),
    };
  } catch (error) {
    return handleApiError(error, event, 'stocks/create');
  }
};
