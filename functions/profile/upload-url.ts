import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const s3Client = new S3Client({});

const bucket = () =>
  process.env.STAGE === 'prod' ? process.env.DOCUMENTS_BUCKET : process.env.BETA_DOCUMENTS_BUCKET;

const HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    if (!event.body) {
      return { statusCode: 400, headers: HEADERS, body: JSON.stringify({ error: 'Request body is required' }) };
    }

    const { fileName, contentType, institutionId } = JSON.parse(event.body);
    if (!fileName || !contentType) {
      return {
        statusCode: 400,
        headers: HEADERS,
        body: JSON.stringify({ error: 'fileName and contentType are required' }),
      };
    }

    const BUCKET_NAME = bucket();
    if (!BUCKET_NAME) {
      return {
        statusCode: 500,
        headers: HEADERS,
        body: JSON.stringify({ error: 'S3 bucket not configured' }),
      };
    }

    const timestamp = Date.now();
    const sanitizedName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const s3Key = `profile/${institutionId || 'default'}/${timestamp}_${sanitizedName}`;

    const command = new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: s3Key,
      ContentType: contentType,
    });

    const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: 300 });
    const fileUrl = `https://${BUCKET_NAME}.s3.amazonaws.com/${s3Key}`;

    return {
      statusCode: 200,
      headers: HEADERS,
      body: JSON.stringify({ uploadUrl, fileUrl, s3Key }),
    };
  } catch (error) {
    console.error('profile upload-url', error);
    return {
      statusCode: 500,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
};
