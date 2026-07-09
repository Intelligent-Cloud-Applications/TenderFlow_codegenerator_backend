import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { HEADERS_JSON } from '../../../shared/list-params';
import { handleApiError } from '../../../shared/api-errors';
import { getInstitutionItemCategoryFilterOptions } from '../../../shared/item-category-index';
import { inventoryDocClient } from '../../dynamo-client';

const docClient = inventoryDocClient;

const TABLE_NAME = process.env.STAGE === 'prod'
  ? process.env.ITEMS_TABLE
  : process.env.BETA_ITEMS_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const institutionId = event.pathParameters?.institutionId?.trim();
    if (!institutionId) {
      return {
        statusCode: 400,
        headers: HEADERS_JSON,
        body: JSON.stringify({ error: 'institutionId (path param) is required' }),
      };
    }

    const filterOptions = await getInstitutionItemCategoryFilterOptions(
      docClient,
      String(TABLE_NAME),
      institutionId,
    );

    return {
      statusCode: 200,
      headers: HEADERS_JSON,
      body: JSON.stringify({
        ...filterOptions,
        message: 'Item field options fetched successfully',
      }),
    };
  } catch (error) {
    return handleApiError(error, event, 'items/list-field-options');
  }
};
