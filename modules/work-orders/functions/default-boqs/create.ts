import { isSupplyBoqType } from '../../../shared/boq-types';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handleApiError } from '../../../shared/api-errors';
import { pickCoalesced } from '../../../shared/field-schema';
import {
  DEFAULT_BOQ_HEADERS,
  buildDefaultBoqId,
  defaultBoqTableName,
  normalizeWorkOrderType,
  normalizeDefaultBoqType,
  normalizeSelectionType,
  parseNum,
  resolveNextSlNo,
  roundMoney,
  formatDefaultBoqRecord,
} from '../../default-boq-shared';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const institutionId = String(
      parsed.institutionId ?? event.queryStringParameters?.institutionId ?? '',
    ).trim();
    const workOrderType = normalizeWorkOrderType(
      pickCoalesced(parsed, 'work_order_type')
        ?? parsed.workOrderType
        ?? parsed.project_type
        ?? parsed.projectType,
    );

    if (!institutionId || !workOrderType) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'institutionId and work_order_type are required' }),
      };
    }

    const boqType = normalizeDefaultBoqType(pickCoalesced(parsed, 'boq_type') ?? parsed.boqType);
    const selectionType = normalizeSelectionType(
      pickCoalesced(parsed, 'selection_type') ?? parsed.selectionType,
    );
    const itemId = String(pickCoalesced(parsed, 'item_id') ?? parsed.itemId ?? '').trim();
    const groupId = String(pickCoalesced(parsed, 'group_id') ?? parsed.groupId ?? '').trim();

    const description = String(
      pickCoalesced(parsed, 'description_of_items')
        ?? parsed.descriptionOfItems
        ?? parsed.description
        ?? '',
    ).trim();

    if (isSupplyBoqType(boqType)) {
      if (!description && !itemId && !groupId) {
        return {
          statusCode: 400,
          headers: DEFAULT_BOQ_HEADERS,
          body: JSON.stringify({ error: 'Supply rows require an item, group, or description' }),
        };
      }
    } else if (!description) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'description_of_items is required' }),
      };
    }

    const slNoRaw = pickCoalesced(parsed, 'sl_no') ?? parsed.slNo;
    const slNo =
      slNoRaw != null && String(slNoRaw).trim() !== ''
        ? Math.max(1, Math.trunc(parseNum(slNoRaw)))
        : await resolveNextSlNo(institutionId, workOrderType);

    const unit = String(parsed.unit ?? '').trim();
    const qty = parseNum(pickCoalesced(parsed, 'qty') ?? parsed.quantity);
    const rate = parseNum(parsed.rate);
    const amountRaw = pickCoalesced(parsed, 'amount') ?? parsed.amount;
    const amount =
      amountRaw != null && String(amountRaw).trim() !== ''
        ? roundMoney(parseNum(amountRaw))
        : roundMoney(qty * rate);

    const now = new Date().toISOString();
    const defaultBoqId = buildDefaultBoqId(workOrderType, slNo);

    const item: Record<string, unknown> = {
      institutionId,
      default_boq_id: defaultBoqId,
      work_order_type: workOrderType,
      project_type: workOrderType,
      sl_no: slNo,
      description_of_items: description,
      unit,
      qty,
      rate,
      amount,
      boq_type: boqType,
      selection_type: isSupplyBoqType(boqType) ? selectionType : 'item',
      ...(itemId ? { item_id: itemId } : {}),
      ...(groupId ? { group_id: groupId } : {}),
      record_type: 'default_boq_template',
      created_at: now,
      updated_at: now,
    };

    await docClient.send(
      new PutCommand({
        TableName: defaultBoqTableName(),
        Item: item,
        ConditionExpression: 'attribute_not_exists(default_boq_id)',
      }),
    );

    return {
      statusCode: 201,
      headers: DEFAULT_BOQ_HEADERS,
      body: JSON.stringify({ message: 'Default BOQ item created', item: formatDefaultBoqRecord(item) }),
    };
  } catch (error) {
    const err = error as { name?: string };
    if (err.name === 'ConditionalCheckFailedException') {
      return {
        statusCode: 409,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'A default BOQ item with this sl_no already exists for the work order type' }),
      };
    }
    return handleApiError(error, event, 'default-boqs/create');
  }
};
