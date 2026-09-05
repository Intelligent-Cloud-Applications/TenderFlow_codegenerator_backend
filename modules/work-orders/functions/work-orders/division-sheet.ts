import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { buildDivisionSheetKey } from '../../../shared/division-sheet';
import { pickCanonicalStageLabel } from '../../../shared/stage-labels';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME =
  process.env.STAGE === 'prod' ? process.env.WORK_ORDERS_TABLE : process.env.BETA_WORK_ORDERS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeSheetLink(raw: unknown): string {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  return `https://${value}`;
}

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const deptNameRaw = event.pathParameters?.deptName;
    const divisionNameRaw = event.pathParameters?.divisionName;
    const departmentName = deptNameRaw ? decodeURIComponent(deptNameRaw).trim() : '';
    const divisionName = divisionNameRaw ? decodeURIComponent(divisionNameRaw).trim() : '';

    if (!departmentName || !divisionName) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'deptName and divisionName path params are required' }),
      };
    }

    const institutionIdRaw = event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripWrappingQuotes(institutionIdRaw) : undefined;

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId (query param) is required' }),
      };
    }

    const sheetKey = buildDivisionSheetKey(departmentName, divisionName);

    if (event.httpMethod === 'GET') {
      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME!,
          Key: {
            institutionId,
            work_order_number: sheetKey,
          },
        }),
      );

      const sheetLink = String(result.Item?.sheet_link ?? result.Item?.sheetLink ?? '').trim();
      const sheetName = String(result.Item?.sheet_name ?? result.Item?.sheetName ?? '').trim();

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify({
          institutionId,
          department_name: departmentName,
          division: divisionName,
          sheet_link: sheetLink,
          sheet_name: sheetName,
        }),
      };
    }

    if (event.httpMethod === 'PUT') {
      if (!event.body) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: 'Request body is required' }),
        };
      }

      const parsed = JSON.parse(event.body) as Record<string, unknown>;
      const sheetLink = normalizeSheetLink(parsed.sheet_link ?? parsed.sheetLink ?? '');
      const sheetName = String(parsed.sheet_name ?? parsed.sheetName ?? '').trim();

      const existing = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME!,
          Key: {
            institutionId,
            work_order_number: sheetKey,
          },
        }),
      );

      const now = new Date().toISOString();
      const canonicalDepartment = pickCanonicalStageLabel([departmentName]);
      const canonicalDivision = pickCanonicalStageLabel([divisionName]);
      const preservedName = sheetName
        || String(existing.Item?.sheet_name ?? existing.Item?.sheetName ?? '').trim();

      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME!,
          Item: {
            institutionId,
            work_order_number: sheetKey,
            record_type: 'division_sheet',
            department_name: canonicalDepartment,
            division: canonicalDivision,
            sheet_link: sheetLink,
            sheet_name: preservedName,
            created_at: (existing.Item?.created_at as string | undefined) ?? now,
            updated_at: now,
          },
        }),
      );

      return {
        statusCode: 200,
        headers: HEADERS,
        body: JSON.stringify({
          message: 'Division sheet link saved successfully',
          institutionId,
          department_name: canonicalDepartment,
          division: canonicalDivision,
          sheet_link: sheetLink,
          sheet_name: preservedName,
        }),
      };
    }

    return {
      statusCode: 405,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Method not allowed' }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/division-sheet');
  }
};
