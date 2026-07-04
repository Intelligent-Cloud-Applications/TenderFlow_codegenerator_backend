import { APIGatewayProxyEvent } from 'aws-lambda';

export function decodeParam(value: string | undefined): string | undefined {
  if (value == null) return undefined;
  try {
    return decodeURIComponent(String(value).trim());
  } catch {
    return String(value).trim();
  }
}

/** Resolve institution + issue keys from path and/or query (supports IDs containing "/"). */
export function resolveIssueKeys(event: APIGatewayProxyEvent): {
  institutionId?: string;
  issueId?: string;
} {
  const institutionId = decodeParam(
    event.pathParameters?.institutionId ?? event.queryStringParameters?.institutionId,
  );

  const pathIssueId = decodeParam(event.pathParameters?.issueId);
  const queryIssueId = decodeParam(event.queryStringParameters?.issueId);

  const issueId = pathIssueId && pathIssueId !== 'by-id'
    ? pathIssueId
    : queryIssueId;

  return { institutionId, issueId };
}
