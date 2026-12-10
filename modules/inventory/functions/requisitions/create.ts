import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { withClusterStatusSync } from '../../cluster-status';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { applyClusterLink } from '../../cluster-link';
import { handleApiError } from '../../../shared/api-errors';
import { syncRecordCounter } from '../../../shared/work-order-counters';
import { prepareCreateRecord, validationErrorResponse } from '../../../shared/schemas';
import {
  parseYearFromDate,
  resolveDocumentNumber,
} from '../../../shared/document-number';
import { resolveTemporaryDraftDocumentNumber } from '../../../shared/temp-draft-id';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.STOCK_REQUISITION_TABLE
  : process.env.BETA_STOCK_REQUISITION_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

async function queryAllRequisitionsForInstitution(institutionId: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let key: Record<string, unknown> | undefined;

  do {
    const page = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME!,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        ExclusiveStartKey: key,
      }),
    );
    items.push(...((page.Items ?? []) as Record<string, unknown>[]));
    key = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (key);

  return items;
}

async function resolveRequisitionId(
  institutionId: string,
  parsed: Record<string, unknown>,
): Promise<string> {
  const statusRaw = String(parsed.status ?? '').trim().toLowerCase();
  const isDraft = statusRaw === 'draft' || parsed.is_draft === true;
  const year = parseYearFromDate(String(parsed.requisition_date ?? parsed.requisitionDate ?? ''));
  const existing = await queryAllRequisitionsForInstitution(institutionId);
  if (isDraft) {
    return resolveTemporaryDraftDocumentNumber(
      String(
        parsed.requisition_id ?? parsed.requisitionId ?? parsed.requisition_number ?? '',
      ),
      existing,
      ['requisition_id', 'requisition_number', 'requisition_no'],
    );
  }
  return resolveDocumentNumber({
    prefix: 'REQ',
    institutionId,
    requested: String(
      parsed.requisition_id ?? parsed.requisitionId ?? parsed.requisition_number ?? '',
    ),
    year,
    existing,
    idFields: ['requisition_id', 'requisition_number', 'requisition_no'],
    dateFields: ['created_at', 'requisition_date'],
  });
}

const mainHandler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    if (!parsed.institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const institutionId = String(parsed.institutionId);
    const requisition_id = await resolveRequisitionId(institutionId, parsed);
    const now = new Date().toISOString();
    const prep = prepareCreateRecord('stock_requisition', {
      ...parsed,
      institutionId,
      requisition_id,
      status: parsed.status ?? 'pending',
      created_at: parsed.created_at ?? now,
      updated_at: now,
    });
    if (!prep.ok) {
      return { ...validationErrorResponse(prep), headers: HEADERS };
    }
    const link = await applyClusterLink(institutionId, prep.data);
    if (!link.ok) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: link.error }) };
    }

    const written = await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME!,
        Item: prep.data,
        ReturnValues: 'ALL_OLD',
      }),
    );
    await syncRecordCounter(docClient, institutionId, 'requisition', written.Attributes, prep.data);

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify({
        ...prep.data,
        requisition_number: requisition_id,
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'requisitions/create');
  }
};

/** Cluster status follows requisitions and challans. */
export const main = withClusterStatusSync(mainHandler);
