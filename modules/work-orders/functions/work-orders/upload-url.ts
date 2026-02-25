import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const s3Client = new S3Client({});

const BUCKET_NAME = process.env.STAGE === 'prod'
    ? process.env.DOCUMENTS_BUCKET
    : process.env.BETA_DOCUMENTS_BUCKET;

const HEADERS = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
};

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
        if (!event.body) {
            return {
                statusCode: 400,
                headers: HEADERS,
                body: JSON.stringify({ error: 'Request body is required' }),
            };
        }

        const { fileName, contentType, institutionId } = JSON.parse(event.body);

        if (!fileName || !contentType) {
            return {
                statusCode: 400,
                headers: HEADERS,
                body: JSON.stringify({ error: 'fileName and contentType are required' }),
            };
        }

        if (!BUCKET_NAME) {
            return {
                statusCode: 500,
                headers: HEADERS,
                body: JSON.stringify({ error: 'S3 bucket not configured' }),
            };
        }

        // Build S3 key: documents/{institutionId}/{timestamp}_{fileName}
        const timestamp = Date.now();
        const sanitizedName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
        const s3Key = `documents/${institutionId || 'default'}/${timestamp}_${sanitizedName}`;

        // Generate presigned PUT URL (valid for 5 minutes)
        // NOTE: Do NOT include ContentType in the command — it becomes a signed
        // header and any mismatch causes a 403 that the browser reports as CORS.
        const command = new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: s3Key,
        });

        const uploadUrl = await getSignedUrl(s3Client, command, {
            expiresIn: 300,
            // Only sign the host header; prevents SDK-generated checksum headers
            // from being included in the signature (browser won't send them).
            signableHeaders: new Set(['host']),
        });

        // The public URL where the file will be accessible after upload
        const fileUrl = `https://${BUCKET_NAME}.s3.amazonaws.com/${s3Key}`;

        return {
            statusCode: 200,
            headers: HEADERS,
            body: JSON.stringify({
                uploadUrl,
                fileUrl,
                s3Key,
            }),
        };
    } catch (error) {
        console.error('Error generating presigned URL:', error);
        return {
            statusCode: 500,
            headers: HEADERS,
            body: JSON.stringify({ error: 'Failed to generate upload URL' }),
        };
    }
};
