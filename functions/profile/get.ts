import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(client);

const TABLE_NAME = process.env.STAGE === 'prod'
    ? process.env.PROFILE_TABLE
    : process.env.BETA_PROFILE_TABLE;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
        // Get institutionId from path parameters
        const institutionId = event.pathParameters?.institutionId;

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

        // Get profile by institution (partition key) and cognitoId (sort key)
        const result = await docClient.send(new GetCommand({
            TableName: TABLE_NAME,
            Key: {
                institution: institutionId,
                cognitoId: cognitoId,
            },
        }));

        if (!result.Item) {
            return {
                statusCode: 404,
                headers: {
                    'Content-Type': 'application/json',
                    'Access-Control-Allow-Origin': '*',
                },
                body: JSON.stringify({ error: 'Profile not found' }),
            };
        }

        return {
            statusCode: 200,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
            },
            body: JSON.stringify(result.Item),
        };
    } catch (error) {
        console.error('Error getting profile:', error);
        return {
            statusCode: 500,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
            },
            body: JSON.stringify({ error: 'Internal server error' }),
        };
    }
};
