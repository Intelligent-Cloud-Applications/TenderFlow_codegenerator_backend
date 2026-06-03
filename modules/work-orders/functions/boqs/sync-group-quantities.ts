import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import {
  resolveBoqGroupSyncTables,
  syncBoqGroupQuantities,
} from '../../../shared/boq-group-quantities';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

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

function decodePathSegment(value: string | undefined): string | undefined {
  if (value == null) return undefined;
  try {
    return stripWrappingQuotes(decodeURIComponent(String(value).trim()));
  } catch {
    return stripWrappingQuotes(String(value).trim());
  }
}

/**
 * POST /boqs/{institutionId}/sync-group-quantities
 *
 * Recalculates groupItemDetails / group_item_details on BOQ lines that use a group:
 *   item_qty = (per-unit group qty from inventory) × (BOQ line qty)
 *
 * When groupId is omitted, pass workOrderNumber — all group ids on that WO's BOQ lines
 * are discovered automatically and each matching line is updated.
 *
 * Query/body:
 * - workOrderNumber (recommended when groupId is omitted)
 * - groupId (optional — narrow to one group)
 * - dryRun=true — preview only
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = decodePathSegment(event.pathParameters?.institutionId);
    const q = event.queryStringParameters ?? {};

    let body: Record<string, unknown> = {};
    if (event.body) {
      try {
        body = JSON.parse(event.body) as Record<string, unknown>;
      } catch {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: 'Request body must be valid JSON' }),
        };
      }
    }

    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required in the path' }),
      };
    }

    const groupId = decodePathSegment(
      String(q.groupId ?? q.group_id ?? body.groupId ?? body.group_id ?? '').trim() || undefined,
    );
    const workOrderNumber = decodePathSegment(
      String(
        q.workOrderNumber
        ?? q.work_order_number
        ?? q.woNumber
        ?? body.workOrderNumber
        ?? body.work_order_number
        ?? body.woNumber
        ?? '',
      ).trim() || undefined,
    );
    const dryRun =
      q.dryRun === 'true'
      || q.dry_run === 'true'
      || body.dryRun === true
      || body.dry_run === true;

    if (!groupId && !workOrderNumber) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({
          error:
            'workOrderNumber is required when groupId is not provided. The sync collects group ids from that work order\'s BOQ lines, then updates each one.',
        }),
      };
    }

    const isProd = process.env.STAGE === 'prod';
    const tables = resolveBoqGroupSyncTables(isProd);
    if (!tables) {
      return {
        statusCode: 500,
        headers: HEADERS,
        body: JSON.stringify({
          error: 'BOQ_ITEMS_TABLE and ITEMS_TABLE environment variables must be configured',
        }),
      };
    }

    const result = await syncBoqGroupQuantities(docClient, tables.boqTable, tables.itemsTable, {
      institutionId,
      groupId,
      workOrderNumber,
      dryRun,
    });

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message: dryRun
          ? 'Dry run complete — no BOQ rows were modified'
          : 'BOQ group item quantities synced successfully',
        ...result,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'boqs/sync-group-quantities');
  }
};
