import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import type {
  APIGatewayProxyStructuredResultV2,
  LambdaFunctionURLHandler,
} from 'aws-lambda';
import { createHash } from 'node:crypto';
import {
  createRemoteJWKSet,
  decodeJwt,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
} from 'jose';

const APP_ID = requiredEnv('APP_ID');
const APP_ARI = requiredEnv('APP_ARI');
const EXPECTED_INSTALLATION_ID = requiredEnv('EXPECTED_INSTALLATION_ID');
const INDEXING_QUEUE_URL = requiredEnv('INDEXING_QUEUE_URL');
const TOKEN_TABLE_NAME = requiredEnv('TOKEN_TABLE_NAME');

const ATLASSIAN_JWKS = createRemoteJWKSet(
  new URL('https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json'),
);
const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});

type ForgeClaims = JWTPayload & {
  app?: {
    apiBaseUrl?: string;
    id?: string;
    installationId?: string;
  };
};

type JsonRecord = Record<string, unknown>;

export const handler: LambdaFunctionURLHandler = async (
  event,
): Promise<APIGatewayProxyStructuredResultV2> => {
  const method = event.requestContext.http.method;
  const path = event.rawPath;

  if (!isAllowedPath(path)) {
    return { statusCode: 404 };
  }

  if (method !== 'POST') {
    return { statusCode: 405 };
  }

  try {
    const fit = bearerToken(event.headers.authorization);
    const claims = await validateFit(fit);
    const systemToken = requiredHeader(
      event.headers['x-forge-oauth-system'],
      'x-forge-oauth-system',
    );
    const installationId = requiredString(
      claims.app?.installationId,
      'FIT app.installationId',
    );
    if (installationId !== EXPECTED_INSTALLATION_ID) {
      throw new ClientError('Unexpected installationId');
    }
    const apiBaseUrl = validateApiBaseUrl(
      requiredString(claims.app?.apiBaseUrl, 'FIT app.apiBaseUrl'),
    );
    const body = parseBody(event.body, event.isBase64Encoded);
    const payload = unwrapPayload(body);

    const writes: Promise<unknown>[] = [
      cacheSystemToken(installationId, apiBaseUrl, systemToken),
    ];

    if (path === '/v1/forge/events') {
      writes.push(enqueueJiraEvent(installationId, apiBaseUrl, payload));
    }

    await Promise.all(writes);

    console.info('Forge invocation accepted', {
      path,
      installationId,
      eventType: stringValue(payload.eventType),
    });

    return { statusCode: 204 };
  } catch (error) {
    const statusCode = isClientError(error) ? 401 : 500;
    console.error('Forge invocation rejected', {
      path,
      statusCode,
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    return { statusCode };
  }
};

async function validateFit(token: string): Promise<ForgeClaims> {
  const { payload } = await jwtVerify<ForgeClaims>(token, ATLASSIAN_JWKS, {
    audience: [APP_ID, APP_ARI],
    issuer: 'forge/invocation-token',
  });

  if (payload.app?.id !== APP_ARI) {
    throw new ClientError('FIT app.id does not match this app');
  }

  return payload;
}

async function cacheSystemToken(
  installationId: string,
  apiBaseUrl: string,
  token: string,
): Promise<void> {
  const expiresAt = decodeJwt(token).exp;
  if (typeof expiresAt !== 'number') {
    throw new ClientError('System token has no expiry');
  }

  await dynamo.send(
    new PutCommand({
      TableName: TOKEN_TABLE_NAME,
      Item: {
        installationId,
        apiBaseUrl,
        systemToken: token,
        expiresAt,
        updatedAt: new Date().toISOString(),
      },
    }),
  );
}

async function enqueueJiraEvent(
  installationId: string,
  apiBaseUrl: string,
  payload: JsonRecord,
): Promise<void> {
  const eventType = requiredString(payload.eventType, 'eventType');
  const timestamp = requiredStringOrNumber(payload.timestamp, 'timestamp');
  const { issueId, issueKey } = jiraEventIssue(payload);
  const idempotencyKey = createHash('sha256')
    .update(`${installationId}:${eventType}:${issueId}:${timestamp}`)
    .digest('hex');

  await sqs.send(
    new SendMessageCommand({
      QueueUrl: INDEXING_QUEUE_URL,
      MessageBody: JSON.stringify({
        version: 1,
        installationId,
        apiBaseUrl,
        eventType,
        issueId,
        issueKey,
        timestamp: String(timestamp),
        idempotencyKey,
        receivedAt: new Date().toISOString(),
      }),
    }),
  );
}

// Issue events carry `issue`; worklog events carry only `worklog.issueId`.
export function jiraEventIssue(payload: JsonRecord): {
  issueId: string;
  issueKey?: string;
} {
  const issue = asRecord(payload.issue);
  if (issue) {
    return {
      issueId: requiredString(issue.id, 'issue.id'),
      issueKey: stringValue(issue.key),
    };
  }
  const worklogIssueId = asRecord(payload.worklog)?.issueId;
  return {
    issueId: requiredString(
      typeof worklogIssueId === 'number' ? String(worklogIssueId) : worklogIssueId,
      'worklog.issueId',
    ),
  };
}

function parseBody(body: string | undefined, isBase64Encoded: boolean): JsonRecord {
  if (!body) {
    return {};
  }

  const decoded = isBase64Encoded
    ? Buffer.from(body, 'base64').toString('utf8')
    : body;
  return asRecord(JSON.parse(decoded)) ?? {};
}

function unwrapPayload(body: JsonRecord): JsonRecord {
  return asRecord(body.payload) ?? body;
}

function bearerToken(authorization: string | undefined): string {
  const match = authorization?.match(/^Bearer (.+)$/i);
  if (!match) {
    throw new ClientError('Missing Forge Invocation Token');
  }
  return match[1];
}

function requiredHeader(value: string | undefined, name: string): string {
  if (!value) {
    throw new ClientError(`Missing ${name} header`);
  }
  return value;
}

function validateApiBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'api.atlassian.com') {
    throw new ClientError('Unexpected FIT app.apiBaseUrl');
  }
  return value.replace(/\/$/, '');
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ClientError(`Missing ${name}`);
  }
  return value;
}

function requiredStringOrNumber(value: unknown, name: string): string | number {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new ClientError(`Missing ${name}`);
  }
  return value;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function isAllowedPath(path: string): boolean {
  return (
    path === '/v1/forge/events' ||
    path === '/v1/forge/lifecycle' ||
    path === '/v1/forge/token-refresh'
  );
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name} environment variable`);
  }
  return value;
}

class ClientError extends Error {}

function isClientError(error: unknown): boolean {
  return (
    error instanceof ClientError ||
    error instanceof SyntaxError ||
    error instanceof joseErrors.JOSEError
  );
}
