import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { queryAllByInstitution } from '../../../shared/institution-query';
import { prepareCreateRecord, validationErrorResponse } from '../../../shared/schemas';
import { resolveDocumentNumber, parseYearFromDate } from '../../../shared/document-number';
import { resolveTemporaryDraftDocumentNumber } from '../../../shared/temp-draft-id';
import { resolveWorkOrdersTable, workOrdersDocClient } from '../../dynamo-client';

const docClient = workOrdersDocClient;
const TABLE_NAME = resolveWorkOrdersTable(process.env.PURCHASE_ORDERS_TABLE, process.env.BETA_PURCHASE_ORDERS_TABLE);

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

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
    const institutionId = String(parsed.institutionId ?? '').trim();
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId is required' }),
      };
    }

    const year = parseYearFromDate(String(parsed.po_date ?? parsed.poDate ?? ''));
    const existing = await queryAllByInstitution(docClient, TABLE_NAME, institutionId);
    const statusRaw = String(parsed.status ?? '').trim().toLowerCase();
    const isDraft = statusRaw === 'draft' || parsed.is_draft === true;
    const requestedPoNumber = String(parsed.po_number ?? parsed.poNumber ?? '').trim();
    const takenPoNumbers = new Set(existing.map((row) => String(row.po_number ?? '').trim()));
    const po_number = isDraft
      ? (requestedPoNumber && !takenPoNumbers.has(requestedPoNumber)
        // Drafts keep the PO number the user saw on the form.
        ? requestedPoNumber
        : resolveTemporaryDraftDocumentNumber(requestedPoNumber, existing, ['po_number']))
      : await resolveDocumentNumber({
        prefix: 'PO',
        institutionId,
        requested: String(parsed.po_number ?? parsed.poNumber ?? ''),
        year,
        existing,
        idFields: ['po_number'],
        dateFields: ['created_at', 'po_date'],
      });

    const now = new Date().toISOString();
    const prep = prepareCreateRecord('purchase_orders', {
      ...parsed,
      institutionId,
      po_number,
      created_at: parsed.created_at ?? now,
      updated_at: now,
    });
    if (!prep.ok) {
      return { ...validationErrorResponse(prep), headers: HEADERS };
    }

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: prep.data,
      }),
    );

    return {
      statusCode: 201,
      headers: HEADERS,
      body: JSON.stringify(prep.data),
    };
  } catch (error) {
    return handleApiError(error, event, 'purchase-orders/create');
  }
};
