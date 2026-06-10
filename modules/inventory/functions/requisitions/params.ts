import { APIGatewayProxyEvent } from 'aws-lambda';

export function decodeParam(value: string | undefined): string | undefined {
  if (value == null) return undefined;
  try {
    return decodeURIComponent(String(value).trim());
  } catch {
    return String(value).trim();
  }
}

/** Resolve institution + requisition keys from path and/or query (supports IDs containing "/"). */
export function resolveRequisitionKeys(event: APIGatewayProxyEvent): {
  institutionId?: string;
  requisitionId?: string;
} {
  const institutionId = decodeParam(
    event.pathParameters?.institutionId ?? event.queryStringParameters?.institutionId,
  );

  const pathRequisitionId = decodeParam(event.pathParameters?.requisitionId);
  const queryRequisitionId = decodeParam(event.queryStringParameters?.requisitionId);

  const requisitionId = pathRequisitionId && pathRequisitionId !== 'by-id'
    ? pathRequisitionId
    : queryRequisitionId;

  return { institutionId, requisitionId };
}
