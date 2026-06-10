import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';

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

    const updateData = JSON.parse(event.body) as {
      boqNumber?: string;
      boqDate?: string;
      woNumber?: string;
      boqType?: BoqType;
      itemId?: string;
      itemDescription?: string;
      qty?: number;
      quantity?: number;
      unit?: string;
      amount?: number;
      groupId?: string;
      groupItemDetails?: unknown;
      [key: string]: unknown;
    };

    const parsedQty = parseNum(updateData.qty ?? updateData.quantity);
    if (parsedQty !== undefined) {
      updateData.qty = parsedQty;
      updateData.quantity = parsedQty;
    }

    const normalizedDescription =
      updateData.itemDescription
      ?? updateData.item_description
      ?? updateData.description;
    if (normalizedDescription !== undefined) {
      updateData.itemDescription = normalizedDescription;
      updateData.item_description = normalizedDescription;
      updateData.description = normalizedDescription;
    }

    const normalizedSerial = updateData.serialNumber ?? updateData.sl_no;
    if (normalizedSerial !== undefined) {
      const serial = String(normalizedSerial).trim();
      updateData.serialNumber = serial;
      updateData.sl_no = serial;
    }

    const normalizedBoqType = (updateData.boqType ?? updateData.boq_type) as BoqType | undefined;
    if (normalizedBoqType) {
      updateData.boqType = normalizedBoqType;
      updateData.boq_type = normalizedBoqType;
    }

    const normalizedRate = parseNum(updateData.rate);
    if (normalizedRate !== undefined) {
      updateData.rate = normalizedRate;
    }

    const normalizedAmount = parseNum(updateData.amount);
    if (normalizedAmount !== undefined) {
      updateData.amount = normalizedAmount;
    }

    const ocrFields = updateData.ocr_fields ?? updateData.ocrFields;
    if (ocrFields && typeof ocrFields === 'object') {
      updateData.ocr_fields = ocrFields;
    }

    const groupItemDetails =
      updateData.group_item_details
      ?? updateData.groupItemDetails;
    if (groupItemDetails !== undefined) {
      updateData.group_item_details = groupItemDetails;
      updateData.groupItemDetails = groupItemDetails;
    }

    const normalizedItemId = updateData.itemId ?? updateData.item_id;
    if (normalizedItemId !== undefined) {
      updateData.itemId = normalizedItemId;
      updateData.item_id = normalizedItemId;
    }

    const normalizedGroupId = updateData.groupId ?? updateData.group_id;
    if (normalizedGroupId !== undefined) {
      updateData.groupId = normalizedGroupId;
      updateData.group_id = normalizedGroupId;
    }

    const normalizedSelectionType = updateData.selection_type ?? updateData.selectionType;
    if (normalizedSelectionType !== undefined) {
      updateData.selection_type = normalizedSelectionType;
      updateData.selectionType = normalizedSelectionType;
    }

    const normalizedWo = updateData.woNumber ?? updateData.work_order_number;
    if (normalizedWo !== undefined) {
      updateData.woNumber = normalizedWo;
      updateData.work_order_number = normalizedWo;
    }

    const boqNumber = updateData.boqNumber ?? boqId;
    if (!boqNumber) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'boqNumber is required (body.boqNumber or path {boqId})' }),
      };
    }

    if (updateData.boqType) {
      const allowedTypes: BoqType[] = ['supply', 'service', 'local_purchase'];
      if (!allowedTypes.includes(updateData.boqType)) {
        return {
          statusCode: 400,
          headers: HEADERS,
          body: JSON.stringify({ error: `boqType must be one of: ${allowedTypes.join(', ')}` }),
        };
      }
    }
    
    const updateExpressions: string[] = [];
    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, any> = {};

    Object.keys(updateData).forEach((key) => {
      if (
        key !== 'institutionId' &&
        key !== 'boq_id' &&
        key !== 'boqNumber' && // don't allow changing PK/SK mapping
        key !== 'created_at' &&
        key !== 'updated_at'
      ) {
        updateExpressions.push(`#${key} = :${key}`);
        expressionAttributeNames[`#${key}`] = key;
        expressionAttributeValues[`:${key}`] = updateData[key];
      }
    });

    updateExpressions.push('#updated_at = :updated_at');
    expressionAttributeNames['#updated_at'] = 'updated_at';
    expressionAttributeValues[':updated_at'] = new Date().toISOString();
    // keep canonical id fields in sync
    updateExpressions.push('#boqNumber = :boqNumber');
    expressionAttributeNames['#boqNumber'] = 'boqNumber';
    expressionAttributeValues[':boqNumber'] = boqNumber;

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
        data: result.Attributes ?? { boqNumber },
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'boqs/update');
  }
};
