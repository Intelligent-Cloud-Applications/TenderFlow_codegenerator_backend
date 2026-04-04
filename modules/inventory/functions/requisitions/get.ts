import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  queryByInstitution,
  scanTable,
} from '../../../shared/list-params';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_REQUISITION_TABLE
  : process.env.BETA_STOCK_REQUISITION_TABLE;

const SEARCH_FIELDS = ['requisition_id', 'status'];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const requisitionId = event.pathParameters?.requisitionId;

    if (institutionId && requisitionId) {
      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME!,
          Key: {
            institutionId,
            requisition_id: requisitionId,
          },
        }),
      );

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Requisition not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);
    if (institutionId) {
      const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
      });
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
    });
    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    console.error('Error getting requisitions:', error);
    return {
      statusCode: 500,
      headers: HEADERS_JSON,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
