import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import {
  buildOperationLocationFilter,
  formatListResponse,
  HEADERS_JSON,
  parseListQuery,
  parseOptionalSingleLoc,
  queryByInstitution,
  readOperationLocation,
  scanTable,
} from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { resolveIssueKeys } from './params';
import { buildChallanRecordsResponse } from './records';
const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_ISSUE_TABLE
  : process.env.BETA_STOCK_ISSUE_TABLE;

const SEARCH_FIELDS = ['issue_id', 'status'];

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const locParsed = parseOptionalSingleLoc(event);
    if (!locParsed.ok) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: locParsed.error }),
      };
    }
    const { loc } = locParsed;

    const institutionId = event.pathParameters?.institutionId;
    const { issueId } = resolveIssueKeys(event);

    if (institutionId && issueId) {
      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME!,
          Key: {
            institutionId,
            issue_id: issueId,
          },
        }),
      );

      if (!result.Item) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Stock issue not found' }),
        };
      }

      const itemLoc = readOperationLocation(result.Item as Record<string, unknown>);
      if (loc && itemLoc !== loc) {
        return {
          statusCode: 404,
          headers: HEADERS_JSON,
          body: JSON.stringify({ error: 'Stock issue not found' }),
        };
      }

      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: JSON.stringify(result.Item),
      };
    }

    const list = parseListQuery(event);
    const locFilter = loc ? buildOperationLocationFilter(loc) : undefined;
    if (institutionId && event.queryStringParameters?.view === 'records') {
      return {
        statusCode: 200,
        headers: HEADERS_JSON,
        body: await buildChallanRecordsResponse({
          issueTable: TABLE_NAME!,
          institutionId,
          query: event.queryStringParameters ?? {},
          list,
          locationFilter: locFilter,
        }),
      };
    }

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
    return handleApiError(error, event, 'issues/get');
  }
};
