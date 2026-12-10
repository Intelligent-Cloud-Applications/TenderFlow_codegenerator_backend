import { isSupplyBoqType } from '../../../shared/boq-types';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { UpdateCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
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
  roundMoney,
  formatDefaultBoqRecord,
} from '../../default-boq-shared';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

function stripQuotes(value: string): string {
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
      event.pathParameters?.institutionId ?? event.queryStringParameters?.institutionId;
    const institutionId = institutionIdRaw ? stripQuotes(institutionIdRaw) : undefined;
    const workOrderType = normalizeWorkOrderType(
      decodeURIComponent(event.pathParameters?.workOrderType ?? ''),
    );
    const slNo = Math.trunc(parseNum(event.pathParameters?.slNo));

    if (!institutionId || !workOrderType || !slNo) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'institutionId, workOrderType and slNo are required' }),
      };
    }

    if (!event.body) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const parsed = JSON.parse(event.body) as Record<string, unknown>;
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = {};
    const sets: string[] = [];
    const removes = new Set<string>();

    const addSet = (attr: string, value: unknown): void => {
      if (removes.has(attr)) return;
      const nameKey = `#${attr}`;
      const valueKey = `:${attr}`;
      names[nameKey] = attr;
      values[valueKey] = value;
      sets.push(`${nameKey} = ${valueKey}`);
    };

    const addRemove = (...attrs: string[]): void => {
      for (const attr of attrs) {
        removes.add(attr);
        sets.splice(0, sets.length, ...sets.filter((expr) => !expr.startsWith(`#${attr} `)));
      }
    };

    const description = String(
      pickCoalesced(parsed, 'description_of_items')
        ?? parsed.descriptionOfItems
        ?? parsed.description
        ?? '',
    ).trim();
    if (description) {
      addSet('description_of_items', description);
    }

    if (parsed.unit != null && String(parsed.unit).trim() !== '') {
      addSet('unit', String(parsed.unit).trim());
    }

    const boqTypeRaw = pickCoalesced(parsed, 'boq_type') ?? parsed.boqType;
    let nextBoqType: ReturnType<typeof normalizeDefaultBoqType> | undefined;
    if (boqTypeRaw != null && String(boqTypeRaw).trim() !== '') {
      nextBoqType = normalizeDefaultBoqType(boqTypeRaw);
      addSet('boq_type', nextBoqType);
      if (!isSupplyBoqType(nextBoqType)) {
        addSet('selection_type', 'item');
        addRemove('item_id', 'group_id');
      }
    }

    const selectionTypeRaw = pickCoalesced(parsed, 'selection_type') ?? parsed.selectionType;
    if (
      selectionTypeRaw != null
      && String(selectionTypeRaw).trim() !== ''
      && (nextBoqType === undefined || isSupplyBoqType(nextBoqType))
    ) {
      addSet('selection_type', normalizeSelectionType(selectionTypeRaw));
    }

    const itemIdRaw = pickCoalesced(parsed, 'item_id') ?? parsed.itemId;
    if (itemIdRaw != null) {
      const itemId = String(itemIdRaw).trim();
      if (itemId) addSet('item_id', itemId);
      else addRemove('item_id');
    }

    const groupIdRaw = pickCoalesced(parsed, 'group_id') ?? parsed.groupId;
    if (groupIdRaw != null) {
      const groupId = String(groupIdRaw).trim();
      if (groupId) addSet('group_id', groupId);
      else addRemove('group_id');
    }

    const qtyProvided = pickCoalesced(parsed, 'qty') ?? parsed.quantity;
    const rateProvided = parsed.rate;
    const amountProvided = pickCoalesced(parsed, 'amount') ?? parsed.amount;

    if (qtyProvided != null) {
      addSet('qty', parseNum(qtyProvided));
    }
    if (rateProvided != null) {
      addSet('rate', parseNum(rateProvided));
    }
    const defaultBoqId = buildDefaultBoqId(workOrderType, slNo);

    const existing = await docClient.send(
      new GetCommand({
        TableName: defaultBoqTableName(),
        Key: { institutionId, default_boq_id: defaultBoqId },
      }),
    );
    if (!existing.Item) {
      return {
        statusCode: 404,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'Default BOQ item not found' }),
      };
    }

    const current = existing.Item as Record<string, unknown>;
    const nextQty = qtyProvided != null ? parseNum(qtyProvided) : parseNum(current.qty);
    const nextRate = rateProvided != null ? parseNum(rateProvided) : parseNum(current.rate);

    if (amountProvided != null) {
      addSet('amount', roundMoney(parseNum(amountProvided)));
    } else if (qtyProvided != null || rateProvided != null) {
      addSet('amount', roundMoney(nextQty * nextRate));
    }

    if (sets.length === 0 && removes.size === 0) {
      return {
        statusCode: 400,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'No valid fields to update' }),
      };
    }

    addSet('updated_at', new Date().toISOString());

    const removeList = Array.from(removes);
    const updateExpression = [
      sets.length > 0 ? `SET ${sets.join(', ')}` : '',
      removeList.length > 0 ? `REMOVE ${removeList.join(', ')}` : '',
    ].filter(Boolean).join(' ');

    const result = await docClient.send(
      new UpdateCommand({
        TableName: defaultBoqTableName(),
        Key: { institutionId, default_boq_id: defaultBoqId },
        UpdateExpression: updateExpression,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ConditionExpression: 'attribute_exists(default_boq_id)',
        ReturnValues: 'ALL_NEW',
      }),
    );

    return {
      statusCode: 200,
      headers: DEFAULT_BOQ_HEADERS,
      body: JSON.stringify({
        message: 'Default BOQ item updated',
        item: formatDefaultBoqRecord((result.Attributes ?? {}) as Record<string, unknown>),
      }),
    };
  } catch (error) {
    const err = error as { name?: string };
    if (err.name === 'ConditionalCheckFailedException') {
      return {
        statusCode: 404,
        headers: DEFAULT_BOQ_HEADERS,
        body: JSON.stringify({ error: 'Default BOQ item not found' }),
      };
    }
    return handleApiError(error, event, 'default-boqs/update');
  }
};
