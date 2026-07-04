import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  buildOperationLocationFilter,
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  parseRequiredSingleLoc,
  queryByInstitution,
  readOperationLocation,
  scanTable,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.RECONCILIATION_TABLE
  : process.env.BETA_RECONCILIATION_TABLE;

const SEARCH_FIELDS = ['reconciliation_id', 'status'];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const locParsed = parseRequiredSingleLoc(event);
    if (!locParsed.ok) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }
    const { loc } = locParsed;

    const institutionId = event.pathParameters?.institutionId;
    const reconciliationId = event.pathParameters?.reconciliationId;

    if (institutionId && reconciliationId) {
      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME!,
          Key: {
            institutionId,
            reconciliation_id: reconciliationId,
          },
        }),
      );

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Reconciliation not found' }),
        };
      }

      const itemLoc = readOperationLocation(result.Item as Record<string, unknown>);
      if (itemLoc !== loc) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Reconciliation not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);
    const locFilter = buildOperationLocationFilter(loc);
    if (institutionId) {
      const result = await queryByInstitution(docClient, TABLE_NAME!, institutionId, list, {
        searchFields: SEARCH_FIELDS,
        extra: locFilter,
      });
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
      };
    }

    const result = await scanTable(docClient, TABLE_NAME!, list, {
      searchFields: SEARCH_FIELDS,
      extra: locFilter,
    });
    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: formatListResponse(result.Items ?? [], result.LastEvaluatedKey, list),
    };
  } catch (error) {
    return handleApiError(error, event, 'reconciliations/get');
  }
};
