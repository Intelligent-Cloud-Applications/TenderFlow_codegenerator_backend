import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.ITEMS_TABLE 
  : process.env.BETA_ITEMS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const item = JSON.parse(event.body);
    
    if (!item.institutionId || !item.item_id) {
      return {
        statusCode: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify({ error: 'institutionId and item_id are required' }),
      };
    }
    
    const itemData = {
      institutionId: item.institutionId,
      item_id: item.item_id,
      rate: item.rate || 0,
      unit: item.unit,
      category: item.category,
      ...item,
    };

    await docClient.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: itemData,
    }));

    return {
      statusCode: 201,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
      body: JSON.stringify(itemData),
    };
  } catch (error) {
    return handleApiError(error, event, 'items/create');
  }
};
