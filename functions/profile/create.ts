import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
    ? process.env.PROFILE_TABLE
    : process.env.BETA_PROFILE_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
        // Decode institutionId from path parameters
        const institutionId = event.pathParameters?.institutionId
            ? decodeURIComponent(event.pathParameters.institutionId)
            : undefined;

        if (!institutionId) {
            return {
                statusCode: 400,
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*',
                },
                body: JSON.stringify({ error: 'institutionId is required' }),
            };
        }

        // Extract cognitoId from request context
        // Try multiple paths depending on authorization method:
        // 1. Cognito User Pool authorizer: authorizer.claims.sub
        // 2. Cognito Identity Pool: identity.cognitoIdentityId
        const cognitoId =
            (event.requestContext?.authorizer as any)?.claims?.sub ||
            (event.requestContext?.identity as any)?.cognitoIdentityId;

        if (!cognitoId) {
            console.error('CognitoId extraction failed. Request context:', JSON.stringify(event.requestContext, null, 2));
            return {
                statusCode: 401,
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*',
                },
                body: JSON.stringify({ error: 'Unauthorized: cognitoId not found in request context' }),
            };
        }

        // Parse user data from request body
        if (!event.body) {
            return {
                statusCode: 400,
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*',
                },
                body: JSON.stringify({ error: 'Request body is required' }),
            };
        }

        const userData = JSON.parse(event.body);

        // Prepare profile item with required keys and user data
        const profileItem = {
            institution: institutionId, // Partition key
            cognitoId: cognitoId,      // Sort key
            ...userData,                // All other user data from body
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };

        // Create profile in DynamoDB
        await docClient.send(new PutCommand({
            TableName: TABLE_NAME,
            Item: profileItem,
        }));

        return {
            statusCode: 201,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
            },
            body: JSON.stringify({
                message: 'Profile created successfully',
                profile: profileItem,
            }),
        };
    } catch (error) {
        console.error('Error creating profile:', error);
        return {
            statusCode: 500,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
            },
            body: JSON.stringify({
                error: 'Internal server error',
                message: error instanceof Error ? error.message : 'Unknown error',
            }),
        };
    }
};
