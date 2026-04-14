import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { handleApiError } from '../../../shared/api-errors';
import {
  getProjectRoot,
  loadDocuments,
  processSinglePageDocument,
  toArray,
} from './ocr-extract-shared';
import { resolveDocumentPageForExtractPage } from './ocr-pdf-split';

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

/**
 * POST /work-orders/ocr/extract-page — one image per request, one Textract call each.
 * Multi-page: call with pageIndex 0, then 1..N-1 with knownHeaders from page 0's data.headers.
 */
export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const rawBody = event.body;
    if (rawBody == null || rawBody === '') {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const body = typeof rawBody === 'string' ? JSON.parse(rawBody) : (rawBody as Record<string, unknown>);
    const pageIndex =
      typeof body.pageIndex === 'number' && body.pageIndex >= 0 ? Math.floor(body.pageIndex) : 0;
    const knownHeaders = Array.isArray(body.knownHeaders)
      ? (body.knownHeaders as unknown[]).filter((h): h is string => typeof h === 'string')
      : [];
    const totalPages = typeof body.totalPages === 'number' && body.totalPages >= 1 ? body.totalPages : undefined;

    if (pageIndex > 0 && knownHeaders.length === 0) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({
          error: 'knownHeaders is required when pageIndex >= 1',
          hint: 'Send the headers array from the pageIndex 0 response (data.headers).',
        }),
      };
    }

    const {
      s3Bucket,
      s3Key,
      s3Keys,
      documentBytes,
      documentBytesArray,
      localFilePath,
      localFilePaths,
      localFilePathBase,
      pageCount,
      extension,
      enhanceImage = false,
    } = body;

    const documents = await loadDocuments({
      localFilePaths: toArray(localFilePaths).length ? toArray(localFilePaths) : toArray(localFilePath),
      localFilePathBase: localFilePathBase as string | undefined,
      pageCount: typeof pageCount === 'number' ? pageCount : undefined,
      extension: extension as string | undefined,
      s3Bucket: s3Bucket as string | undefined,
      s3Keys: toArray(s3Keys).length ? toArray(s3Keys) : toArray(s3Key),
      documentBytesArray: toArray(documentBytesArray).length
        ? toArray(documentBytesArray)
        : toArray(documentBytes),
    });

    if (documents.length === 0) {
      const projectRoot = await getProjectRoot();
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({
          error: 'No document provided or file not found',
          received: {
            localFilePaths: toArray(localFilePaths).length ? toArray(localFilePaths) : toArray(localFilePath),
            localFilePathBase,
            pageCount,
            s3KeysCount: toArray(s3Keys).length || toArray(s3Key).length,
            documentBytesCount: toArray(documentBytesArray).length || toArray(documentBytes).length,
          },
          projectRootResolved: projectRoot,
          hint: 'Send exactly one page per request (e.g. one base64 image or one s3Key).',
        }),
      };
    }

    if (documents.length > 1) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({
          error: 'extract-page accepts only one image per request',
          receivedCount: documents.length,
          hint: 'Call POST /work-orders/ocr/extract-page once per page with pageIndex 0, 1, 2, ...',
        }),
      };
    }

    const resolved = await resolveDocumentPageForExtractPage(documents[0], pageIndex);
    if ('error' in resolved) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({
          error: resolved.error,
          hint:
            'Multi-page PDFs are split server-side; use pageIndex 0, 1, … for each page. Images use pageIndex 0 only.',
        }),
      };
    }

    const extracted = await processSinglePageDocument(resolved.doc, {
      pageIndex,
      knownHeaders: pageIndex === 0 ? [] : knownHeaders,
      enhanceImage: Boolean(enhanceImage),
      totalPages,
    });

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({
        success: true,
        pageIndex,
        totalPages: totalPages ?? extracted.metadata.totalPages,
        data: extracted,
        rawBlocks: extracted.metadata.rawBlocks ?? 0,
        mergeHint: {
          nextPageIndex: pageIndex + 1,
          message:
            'Concatenate data.items from each response in pageIndex order. Reuse data.headers from pageIndex 0 for all pageIndex >= 1 requests.',
        },
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'work-orders/ocr-extract-page');
  }
};
