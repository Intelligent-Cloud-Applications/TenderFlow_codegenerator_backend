import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import {
  buildUpdateExpressionParts,
  pickCoalesced,
  prepareUpdatePayload,
} from '../../../shared/field-schema';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod' 
  ? process.env.BOQ_ITEMS_TABLE 
  : process.env.BETA_BOQ_ITEMS_TABLE;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

type BoqType = 'supply' | 'service' | 'local_purchase';

function parseNum(v: unknown): number | undefined {
  if (v == null || v === '') return undefined;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? n : undefined;
}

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

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionIdRaw =
      event.queryStringParameters?.institutionId ?? event.pathParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripWrappingQuotes(institutionIdRaw) : undefined;

    const boqIdRaw = event.pathParameters?.boqId;
    const boqId = boqIdRaw ? decodeURIComponent(boqIdRaw) : undefined;

    if (!institutionId || !event.body) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'institutionId and request body are required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const updateData = prepareUpdatePayload(parsed, ['boq_id']);

    const parsedQty = parseNum(pickCoalesced(parsed, 'quantity'));
    if (parsedQty !== undefined) {
      updateData.quantity = parsedQty;
    }

    const normalizedDescription = pickCoalesced(parsed, 'item_description');
    if (normalizedDescription !== undefined) {
      updateData.item_description = normalizedDescription;
    }

    const normalizedSerial = pickCoalesced(parsed, 'sl_no');
    if (normalizedSerial !== undefined) {
      updateData.sl_no = String(normalizedSerial).trim();
    }

    const normalizedBoqType = pickCoalesced(parsed, 'boq_type') as BoqType | undefined;
    if (normalizedBoqType) {
      updateData.boq_type = normalizedBoqType;
    }

    const normalizedRate = parseNum(parsed.rate);
    if (normalizedRate !== undefined) {
      updateData.rate = normalizedRate;
    }

    const normalizedAmount = parseNum(parsed.amount);
    if (normalizedAmount !== undefined) {
      updateData.amount = normalizedAmount;
    }

    const ocrFields = pickCoalesced(parsed, 'ocr_fields');
    if (ocrFields && typeof ocrFields === 'object') {
      updateData.ocr_fields = ocrFields;
    }

    const groupItemDetails = pickCoalesced(parsed, 'group_item_details');
    if (groupItemDetails !== undefined) {
      updateData.group_item_details = groupItemDetails;
    }

    const normalizedItemId = pickCoalesced(parsed, 'item_id');
    if (normalizedItemId !== undefined) {
      updateData.item_id = normalizedItemId;
    }

    const normalizedGroupId = pickCoalesced(parsed, 'group_id');
    if (normalizedGroupId !== undefined) {
      updateData.group_id = normalizedGroupId;
    }

    const normalizedSelectionType = pickCoalesced(parsed, 'selection_type');
    if (normalizedSelectionType !== undefined) {
      updateData.selection_type = normalizedSelectionType;
    }

    const normalizedWo = pickCoalesced(parsed, 'work_order_number');
    if (normalizedWo !== undefined) {
      updateData.work_order_number = normalizedWo;
    }

    const boqNumber = String(pickCoalesced(parsed, 'boq_id') ?? boqId ?? '').trim();
    if (!boqNumber) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'boq_id is required (body.boq_id or path {boqId})' }),
      };
    }

    if (updateData.boq_type) {
      const allowedTypes: BoqType[] = ['supply', 'service', 'local_purchase'];
      if (!allowedTypes.includes(updateData.boq_type as BoqType)) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: `boq_type must be one of: ${allowedTypes.join(', ')}` }),
        };
      }
    }

    const { updateExpressions, expressionAttributeNames, expressionAttributeValues } =
      buildUpdateExpressionParts(updateData);

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();

    const result = await docClient.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { 
        institutionId,
        boq_id: boqNumber,
      },
      UpdateExpression: `SET ${updateExpressions.join(', ')}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ReturnValues: 'ALL_NEW',
    }));

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        message: 'BOQ updated successfully',
        data: result.Attributes ?? { boq_id: boqNumber },
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'boqs/update');
  }
};
