/** Sorting and paging shared by the staff log and work order log APIs. */
import { APIGatewayProxyEvent } from 'aws-lambda';

export const LOG_PAGE_SIZE = 30;
const MAX_LOG_PAGE_SIZE = 100;

export function readPageParams(event: APIGatewayProxyEvent) {
  const q = event.queryStringParameters ?? {};
  const limit = Math.floor(Number(q.limit)) || LOG_PAGE_SIZE;
  return {
    limit: Math.min(MAX_LOG_PAGE_SIZE, Math.max(1, limit)),
    offset: Math.max(0, Math.floor(Number(q.offset)) || 0),
    oldestFirst: q.order === 'asc',
  };
}

export function sortAndPage<T extends { id: string; createdAt: string }>(
  entries: T[],
  { limit, offset, oldestFirst }: ReturnType<typeof readPageParams>,
) {
  const sorted = [...entries].sort((a, b) => {
    // The id breaks ties, so records saved at the same instant never move between pages.
    const diff = a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
    return oldestFirst ? diff : -diff;
  });

  return {
    total: sorted.length,
    next_offset: offset + limit < sorted.length ? offset + limit : null,
    entries: sorted.slice(offset, offset + limit),
  };
}
