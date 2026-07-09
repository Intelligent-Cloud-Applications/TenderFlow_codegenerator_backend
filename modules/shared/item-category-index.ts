import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';

export type ItemCategoryFilterOptions = {
  categories: string[];
  sub_categories_by_category: Record<string, string[]>;
};

function readCategoryFields(item: Record<string, unknown>): { category: string; subCategory: string } {
  const category = String(
    item.category ?? item.item_category ?? item.category_name ?? '',
  ).trim();
  const subCategory = String(
    item.sub_category ?? item.subCategory ?? item.sub_category_name ?? '',
  ).trim();
  return { category, subCategory };
}

export function buildItemCategoryFilterOptions(
  items: Record<string, unknown>[],
): ItemCategoryFilterOptions {
  const map = new Map<string, Set<string>>();

  for (const item of items) {
    const { category, subCategory } = readCategoryFields(item);
    if (!category) continue;
    if (!map.has(category)) map.set(category, new Set());
    if (subCategory) map.get(category)!.add(subCategory);
  }

  const categories = Array.from(map.keys()).sort((a, b) => a.localeCompare(b));
  const sub_categories_by_category: Record<string, string[]> = {};
  for (const [category, subs] of map) {
    sub_categories_by_category[category] = Array.from(subs).sort((a, b) => a.localeCompare(b));
  }

  return { categories, sub_categories_by_category };
}

const categoryIndexCache = new Map<string, { at: number; data: ItemCategoryFilterOptions }>();
const CATEGORY_INDEX_CACHE_TTL_MS = 5 * 60 * 1000;

export async function getInstitutionItemCategoryFilterOptions(
  docClient: DynamoDBDocumentClient,
  tableName: string,
  institutionId: string,
): Promise<ItemCategoryFilterOptions> {
  const cacheKey = `${tableName}::${institutionId}`;
  const cached = categoryIndexCache.get(cacheKey);
  if (cached && Date.now() - cached.at < CATEGORY_INDEX_CACHE_TTL_MS) {
    return cached.data;
  }

  const collected: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  for (;;) {
    const page = await docClient.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'institutionId = :i',
        ExpressionAttributeValues: { ':i': institutionId },
        Limit: 500,
        ExclusiveStartKey: lastKey,
      }),
    );

    collected.push(...((page.Items ?? []) as Record<string, unknown>[]));
    lastKey = page.LastEvaluatedKey;
    if (!lastKey) break;
  }

  const data = buildItemCategoryFilterOptions(collected);
  categoryIndexCache.set(cacheKey, { at: Date.now(), data });
  return data;
}
