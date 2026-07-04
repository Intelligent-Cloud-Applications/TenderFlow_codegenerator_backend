import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { inventoryDocClient } from '../../dynamo-client';
import { handleApiError } from '../../../shared/api-errors';
import { prepareCreateRecord, validationErrorResponse } from '../../../shared/schemas';
import {
  isStructuredRequisitionNumber,
  nextSequentialRequisitionNumberFromLatest,
  parseYearFromDate,
} from '../../../shared/requisition-number';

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
  const year = parseYearFromDate(String(parsed.requisition_date ?? parsed.requisitionDate ?? ''));
  const requested = String(
    parsed.requisition_id ?? parsed.requisitionId ?? parsed.requisition_number ?? '',
  ).trim();

  if (requested && requested.toUpperCase() !== 'AUTO') {
    const existing = await queryAllRequisitionsForInstitution(institutionId);
    const taken = new Set(
      existing.map((row) => String(row.requisition_id ?? '').trim()).filter(Boolean),
    );
    if (!taken.has(requested)) return requested;
    if (isStructuredRequisitionNumber(requested)) {
      return nextSequentialRequisitionNumberFromLatest(existing, year);
    }
  }

  const existing = await queryAllRequisitionsForInstitution(institutionId);
  return nextSequentialRequisitionNumberFromLatest(existing, year);
}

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

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME!,
        Item: prep.data,
      }),
    );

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
