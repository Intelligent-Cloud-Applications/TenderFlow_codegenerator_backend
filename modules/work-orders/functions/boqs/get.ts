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
  ? process.env.BOQ_ITEMS_TABLE
  : process.env.BETA_BOQ_ITEMS_TABLE;

const SEARCH_FIELDS = ['boq_id', 'boqNumber', 'woNumber', 'work_order_number', 'itemDescription', 'item_description'];

const HEADERS = HEADERS_JSON;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId;
    const boqId = event.pathParameters?.boqId;
    const workOrderNumber = event.pathParameters?.workOrderNumber
      ? decodeURIComponent(event.pathParameters.workOrderNumber)
      : undefined;

    if (institutionId && boqId) {
      const result = await docClient.send(new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          institutionId,
          boq_id: boqId,
        },
      }));

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS,
          body: JSON.stringify({ error: 'BOQ not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);

    const woFilter =
      institutionId && workOrderNumber
        ? {
            FilterExpression: 'work_order_number = :workOrderNumber',
            ExpressionAttributeValues: { ':workOrderNumber': workOrderNumber },
          }
        : undefined;

    if (institutionId) {
      const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
        extra: woFilter,
      });
      return {
        statusCode: 200,
        headers: HEADERS,
        body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
    });
    return {
      statusCode: 200,
      headers: HEADERS,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    console.error('Error getting BOQ:', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
