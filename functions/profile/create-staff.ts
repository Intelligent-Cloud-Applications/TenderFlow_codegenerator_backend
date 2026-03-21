import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { CognitoIdentityProviderClient, AdminCreateUserCommand, AdminSetUserPasswordCommand, AdminInitiateAuthCommand } from '@aws-sdk/client-cognito-identity-provider';
import { CognitoIdentityClient, GetIdCommand } from '@aws-sdk/client-cognito-identity';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);

const cognitoClient = new CognitoIdentityProviderClient({});
const identityClient = new CognitoIdentityClient({});

const TABLE_NAME = process.env.STAGE === 'prod'
    ? process.env.PROFILE_TABLE
    : process.env.BETA_PROFILE_TABLE;

const USER_POOL_ID = process.env.STAGE === 'prod'
    ? process.env.COGNITO_USER_POOL_ID
    : process.env.BETA_COGNITO_USER_POOL_ID;

const CLIENT_ID = process.env.STAGE === 'prod'
    ? process.env.COGNITO_CLIENT_ID
    : process.env.BETA_COGNITO_CLIENT_ID;

const IDENTITY_POOL_ID = process.env.STAGE === 'prod'
    ? process.env.COGNITO_IDENTITY_POOL_ID
    : process.env.BETA_COGNITO_IDENTITY_POOL_ID;

export const main = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
        const institutionId = event.pathParameters?.institutionId
            ? decodeURIComponent(event.pathParameters.institutionId)
            : undefined;

        if (!institutionId) {
            return {
                statusCode: 400,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ error: 'institutionId is required' }),
            };
        }

        if (!event.body) {
            return {
                statusCode: 400,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ error: 'Request body is required' }),
            };
        }

        const userData = JSON.parse(event.body);
        const { emailId, name, role, password, phoneNumber, profilePicture } = userData;

        if (!emailId || !name || !role) {
            return {
                statusCode: 400,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ error: 'emailId, name, and role are required' }),
            };
        }

        // 1. Create User in Cognito
        const createUserParams: any = {
            UserPoolId: USER_POOL_ID,
            Username: emailId,
            UserAttributes: [
                { Name: 'email', Value: emailId },
                { Name: 'email_verified', Value: 'true' },
            ],
            DesiredDeliveryMediums: ['EMAIL'],
        };

        if (password) {
            createUserParams.MessageAction = 'SUPPRESS'; // Do not send email if custom password is provided
            createUserParams.TemporaryPassword = password;
        }

        if (phoneNumber) {
            createUserParams.UserAttributes.push({ Name: 'phone_number', Value: phoneNumber });
        }

        if (profilePicture) {
            createUserParams.UserAttributes.push({ Name: 'picture', Value: profilePicture });
        }

        await cognitoClient.send(new AdminCreateUserCommand(createUserParams));
        
        const finalPassword = password || 'Password@123';

        // 2. Set permanent password to avoid NEW_PASSWORD_REQUIRED challenge
        await cognitoClient.send(new AdminSetUserPasswordCommand({
            UserPoolId: USER_POOL_ID,
            Username: emailId,
            Password: finalPassword,
            Permanent: true,
        }));

        // 3. Initiate Auth to get tokens
        const authResponse = await cognitoClient.send(new AdminInitiateAuthCommand({
            AuthFlow: 'ADMIN_NO_SRP_AUTH',
            UserPoolId: USER_POOL_ID,
            ClientId: CLIENT_ID,
            AuthParameters: {
                USERNAME: emailId,
                PASSWORD: finalPassword,
            },
        }));

        const idToken = authResponse.AuthenticationResult?.IdToken;
        if (!idToken) {
            throw new Error('Failed to get IdToken from auth response');
        }

        // 4. Get Identity ID from Identity Pool
        const region = process.env.AWS_REGION || USER_POOL_ID?.split('_')[0] || 'us-east-2';
        const identityResponse = await identityClient.send(new GetIdCommand({
            IdentityPoolId: IDENTITY_POOL_ID,
            Logins: {
                [`cognito-idp.${region}.amazonaws.com/${USER_POOL_ID}`]: idToken,
            },
        }));

        const cognitoId = identityResponse.IdentityId;

        if (!cognitoId) {
            throw new Error('Failed to retrieve identity ID from identity pool');
        }

        // 5. Add User Profile to DynamoDB
        const profileItem = {
            institution: institutionId,
            cognitoId: cognitoId,
            emailId,
            name,
            role,
            phoneNumber,
            profilePicture,
            status: 'ACTIVE',
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };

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
                message: 'Staff created successfully',
                profile: profileItem,
            }),
        };
    } catch (error) {
        console.error('Error creating staff:', error);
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
