import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatListResponse,
  HEADERS_JSON,
  mergeFilterExpressions,
  parseListQuery,
  queryByInstitution,
  scanTable,
} from '../../../shared/list-params';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCKS_TABLE
  : process.env.BETA_STOCKS_TABLE;

const SEARCH_FIELDS = ['stock_id', 'product_id'];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const stockId = event.pathParameters?.stockId;
    const itemId = event.pathParameters?.itemId;
    const productId = event.queryStringParameters?.productId;

    if (institutionId && stockId) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          stock_id: stockId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Stock not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);

    const productFilter = productId || itemId
      ? mergeFilterExpressions({
          FilterExpression: 'product_id = :productId',
          ExpressionAttributeValues: { ':productId': (productId || itemId)! },
        })
      : undefined;

    if (institutionId) {
      const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
        extra: productFilter,
      });
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
      extra: productFilter,
    });
    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    console.error('Error getting stock:', error);
    return {
      statusCode: 500,
      headers: HEADERS_JSON,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
