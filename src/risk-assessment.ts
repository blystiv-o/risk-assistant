import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  LambdaFunctionURLHandler,
} from 'aws-lambda';
import { randomUUID } from 'node:crypto';
import {
  createRemoteJWKSet,
  errors as joseErrors,
  jwtVerify,
  type JWTPayload,
} from 'jose';
import {
  adfToPlainText,
  normalizeInline,
  normalizeWhitespace,
} from './normalization';
import {
  DEFAULT_SATURATION,
  isValidSaturation,
  MAX_PATTERN_COUNT_OVERRIDE,
  type ConfidenceOverrides,
  type ScoreParameters,
} from './risk-calculations';
import { generateRiskAssessment } from './risk-generation';
import { RiskAssessmentError, type RiskErrorCode } from './risk-errors';
import { findRiskCandidates, readSearchConfig } from './risk-search';
import type {
  CurrentIssue,
  GeneratedRiskAssessment,
  RiskAssessmentResponse,
  RiskCandidate,
  RiskClassificationStats,
} from './risk-types';

const APP_ID = requiredEnv('APP_ID');
const APP_ARI = requiredEnv('APP_ARI');
const EXPECTED_INSTALLATION_ID = requiredEnv('EXPECTED_INSTALLATION_ID');
const PANEL_MODULE_KEY = 'risk-assessment-panel';
const ENDPOINT_MODULE_KEY = 'risk-assessment';
const DEADLINE_MS = 22_000;
const MAX_REQUEST_BYTES = 4 * 1024;
const MAX_RESPONSE_BYTES = 128 * 1024;
const ANALYSIS_LIMIT = integerEnv('RISK_ANALYSIS_LIMIT', 1, 20);
const SEARCH_CONFIG = readSearchConfig();

const ATLASSIAN_JWKS = createRemoteJWKSet(
  new URL('https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json'),
);

type JsonRecord = Record<string, unknown>;

type ForgeClaims = JWTPayload & {
  app?: {
    apiBaseUrl?: string;
    id?: string;
    installationId?: string;
    module?: { key?: string; type?: string };
  };
  context?: {
    moduleKey?: string;
    issueId?: string | number;
    issueKey?: string;
    extension?: {
      type?: string;
      moduleKey?: string;
      issueId?: string | number;
      issueKey?: string;
      issue?: { id?: string | number; key?: string };
    };
  };
};

type AssessmentRequest = {
  issueId: string;
  issueKey: string;
  parameters: ScoreParameters;
};

export type AssessmentDependencies = {
  validateFit: (token: string) => Promise<ForgeClaims>;
  fetchCurrentIssue: (
    apiBaseUrl: string,
    userToken: string,
    issueId: string,
    deadline: number,
  ) => Promise<CurrentIssue>;
  findCandidates: (
    issue: CurrentIssue,
    deadline: number,
  ) => Promise<RiskCandidate[]>;
  filterVisibleCandidates: (
    apiBaseUrl: string,
    userToken: string,
    candidates: RiskCandidate[],
    deadline: number,
  ) => Promise<RiskCandidate[]>;
  generate: (
    issue: CurrentIssue,
    candidates: RiskCandidate[],
    deadline: number,
    parameters: ScoreParameters,
  ) => Promise<GeneratedRiskAssessment>;
  now: () => Date;
  requestId: () => string;
};

const productionDependencies: AssessmentDependencies = {
  validateFit,
  fetchCurrentIssue,
  findCandidates: (issue, deadline) =>
    findRiskCandidates(issue, SEARCH_CONFIG, deadline),
  filterVisibleCandidates,
  generate: generateRiskAssessment,
  now: () => new Date(),
  requestId: randomUUID,
};

export const handler: LambdaFunctionURLHandler = createRiskAssessmentHandler(
  productionDependencies,
);

export function createRiskAssessmentHandler(
  dependencies: AssessmentDependencies,
): LambdaFunctionURLHandler {
  return async (event) => {
    const requestId = dependencies.requestId();
    const startedAt = Date.now();
    const deadline = startedAt + DEADLINE_MS;
    const timings: Record<string, number> = {};

    try {
      validateRoute(event);
      const authStarted = Date.now();
      const claims = await dependencies.validateFit(
        bearerToken(event.headers.authorization),
      );
      const userToken = requiredHeader(
        event.headers['x-forge-oauth-user'],
        'x-forge-oauth-user',
      );
      const request = parseRequest(event);
      const context = validateInvocation(claims, request);
      timings.auth = Date.now() - authStarted;

      const jiraStarted = Date.now();
      const issue = await dependencies.fetchCurrentIssue(
        context.apiBaseUrl,
        userToken,
        request.issueId,
        deadline,
      );
      timings.currentIssue = Date.now() - jiraStarted;

      if (!issue.summary || issue.description.trim().length < 50) {
        return successResponse(
          {
            requestId,
            status: 'insufficient_context',
            assessedAt: dependencies.now().toISOString(),
            risks: [],
          },
          requestId,
          startedAt,
          timings,
          0,
          0,
        );
      }

      const searchStarted = Date.now();
      const found = await dependencies.findCandidates(issue, deadline);
      timings.search = Date.now() - searchStarted;

      const permissionsStarted = Date.now();
      const visible = (
        await dependencies.filterVisibleCandidates(
          context.apiBaseUrl,
          userToken,
          found,
          deadline,
        )
      ).slice(0, ANALYSIS_LIMIT);
      timings.permissions = Date.now() - permissionsStarted;

      if (visible.length === 0) {
        return successResponse(
          {
            requestId,
            status: 'insufficient_data',
            assessedAt: dependencies.now().toISOString(),
            risks: [],
          },
          requestId,
          startedAt,
          timings,
          found.length,
          0,
        );
      }

      const generationStarted = Date.now();
      const { assessment, stats } = await dependencies.generate(
        issue,
        visible,
        deadline,
        request.parameters,
      );
      timings.generation = Date.now() - generationStarted;
      return successResponse(
        {
          requestId,
          status: 'completed',
          assessedAt: dependencies.now().toISOString(),
          ...assessment,
        },
        requestId,
        startedAt,
        timings,
        found.length,
        visible.length,
        stats,
      );
    } catch (error) {
      const mapped = mapError(error);
      console.error('Risk assessment failed', {
        requestId,
        durationMs: Date.now() - startedAt,
        timings,
        errorCode: mapped.code,
        reason: mapped.message,
      });
      return jsonResponse(mapped.statusCode, {
        requestId,
        error: { code: mapped.code, message: publicMessage(mapped.code) },
      });
    }
  };
}

export async function fetchCurrentIssue(
  apiBaseUrl: string,
  userToken: string,
  issueId: string,
  deadline: number,
): Promise<CurrentIssue> {
  const url = new URL(
    `${apiBaseUrl}/rest/api/3/issue/${encodeURIComponent(issueId)}`,
  );
  url.searchParams.set(
    'fields',
    [
      'summary',
      'description',
      'project',
      'issuetype',
      'priority',
      'status',
      'components',
      'labels',
      'versions',
    ].join(','),
  );
  const response = await jiraFetch(url, userToken, deadline);
  console.info('External request completed', {
    service: 'Jira',
    operation: 'currentIssue',
    status: response.status,
  });
  if (response.status === 403) {
    throw new RiskAssessmentError('FORBIDDEN', 403, 'Access denied.');
  }
  if (response.status === 404) {
    throw new RiskAssessmentError('ISSUE_NOT_FOUND', 404, 'Issue not found.');
  }
  if (!response.ok) {
    throw jiraFailure(response.status);
  }
  const issue = asRecord(await response.json());
  const fields = asRecord(issue?.fields);
  if (!issue || !fields) {
    throw internalError();
  }
  return {
    id: requiredJiraString(issue.id),
    key: requiredJiraString(issue.key),
    summary: normalizeInline(requiredJiraString(fields.summary)),
    description: normalizeWhitespace(adfToPlainText(fields.description)),
    projectKey: nestedNameOrKey(fields.project, 'key'),
    issueType: nestedNameOrKey(fields.issuetype, 'name'),
    priority: optionalNestedName(fields.priority),
    status: nestedNameOrKey(fields.status, 'name'),
    components: nestedNames(fields.components),
    labels: stringList(fields.labels),
    affectedVersions: nestedNames(fields.versions),
  };
}

export async function filterVisibleCandidates(
  apiBaseUrl: string,
  userToken: string,
  candidates: RiskCandidate[],
  deadline: number,
): Promise<RiskCandidate[]> {
  if (candidates.length === 0) {
    return [];
  }
  const safeCandidates = candidates.filter((candidate) =>
    /^[A-Z][A-Z0-9_]*-\d+$/i.test(candidate.key),
  );
  if (safeCandidates.length === 0) {
    return [];
  }
  const url = new URL(`${apiBaseUrl}/rest/api/3/search/jql`);
  const response = await jiraFetch(url, userToken, deadline, {
    method: 'POST',
    body: JSON.stringify({
      jql: `key in (${safeCandidates.map((item) => `"${item.key}"`).join(',')})`,
      fields: ['summary'],
      maxResults: safeCandidates.length,
    }),
  });
  console.info('External request completed', {
    service: 'Jira',
    operation: 'candidateVisibility',
    status: response.status,
  });
  if (response.status === 403) {
    throw new RiskAssessmentError('FORBIDDEN', 403, 'Access denied.');
  }
  if (!response.ok) {
    throw jiraFailure(response.status);
  }
  const body = asRecord(await response.json());
  if (!body || !Array.isArray(body.issues)) {
    throw internalError();
  }
  const summaries = new Map<string, string>();
  for (const value of body.issues) {
    const issue = asRecord(value);
    const fields = asRecord(issue?.fields);
    if (typeof issue?.key === 'string' && typeof fields?.summary === 'string') {
      summaries.set(issue.key, fields.summary);
    }
  }
  return safeCandidates
    .filter((candidate) => summaries.has(candidate.key))
    .map((candidate) => ({
      ...candidate,
      summary: summaries.get(candidate.key) as string,
    }));
}

async function validateFit(token: string): Promise<ForgeClaims> {
  const { payload } = await jwtVerify<ForgeClaims>(token, ATLASSIAN_JWKS, {
    audience: [APP_ID, APP_ARI],
    issuer: 'forge/invocation-token',
  });
  if (payload.app?.id !== APP_ARI) {
    throw new RiskAssessmentError('UNAUTHORIZED', 401, 'Invalid invocation.');
  }
  return payload;
}

function validateInvocation(
  claims: ForgeClaims,
  request: AssessmentRequest,
): { apiBaseUrl: string } {
  if (claims.app?.installationId !== EXPECTED_INSTALLATION_ID) {
    throw new RiskAssessmentError('UNAUTHORIZED', 401, 'Invalid invocation.');
  }
  if (
    claims.app.module?.key !== ENDPOINT_MODULE_KEY &&
    claims.app.module?.key !== PANEL_MODULE_KEY
  ) {
    throw new RiskAssessmentError(
      'FORBIDDEN',
      403,
      'Unexpected invoking module key.',
    );
  }
  const extension = claims.context?.extension;
  if (extension?.type !== 'jira:issuePanel') {
    throw new RiskAssessmentError(
      'FORBIDDEN',
      403,
      'Unexpected extension type.',
    );
  }
  const contextModuleKey = claims.context?.moduleKey ?? extension.moduleKey;
  if (contextModuleKey !== undefined && contextModuleKey !== PANEL_MODULE_KEY) {
    throw new RiskAssessmentError(
      'FORBIDDEN',
      403,
      'Unexpected issue panel module key.',
    );
  }
  const contextIssueId =
    extension.issue?.id ?? extension.issueId ?? claims.context?.issueId;
  const contextIssueKey =
    extension.issue?.key ?? extension.issueKey ?? claims.context?.issueKey;
  if (
    String(contextIssueId ?? '') !== request.issueId ||
    contextIssueKey !== request.issueKey
  ) {
    throw new RiskAssessmentError(
      'FORBIDDEN',
      403,
      'Issue context does not match the request.',
    );
  }
  return {
    apiBaseUrl: validateApiBaseUrl(
      requiredJiraString(claims.app.apiBaseUrl),
    ),
  };
}

function validateRoute(event: APIGatewayProxyEventV2): void {
  if (event.rawPath !== '/v1/risks/evaluate') {
    throw new RiskAssessmentError('INVALID_REQUEST', 404, 'Not found.');
  }
  if (event.requestContext.http.method !== 'POST') {
    throw new RiskAssessmentError(
      'INVALID_REQUEST',
      400,
      'Invalid request method.',
    );
  }
}

function parseRequest(event: APIGatewayProxyEventV2): AssessmentRequest {
  if (!event.body) {
    throw invalidRequest();
  }
  const bodyText = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  if (Buffer.byteLength(bodyText, 'utf8') > MAX_REQUEST_BYTES) {
    throw invalidRequest();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw invalidRequest();
  }
  const body = asRecord(parsed);
  if (
    !body ||
    typeof body.issueId !== 'string' ||
    !/^\d+$/.test(body.issueId) ||
    typeof body.issueKey !== 'string' ||
    !/^[A-Z][A-Z0-9_]*-\d+$/i.test(body.issueKey)
  ) {
    throw invalidRequest();
  }
  const risk =
    body.saturation === undefined ? DEFAULT_SATURATION.risk : body.saturation;
  const confidence =
    body.confidenceSaturation === undefined
      ? DEFAULT_SATURATION.confidence
      : body.confidenceSaturation;
  if (!isValidSaturation(risk) || !isValidSaturation(confidence)) {
    throw invalidRequest();
  }
  return {
    issueId: body.issueId,
    issueKey: body.issueKey,
    parameters: {
      saturation: { risk, confidence },
      confidenceOverrides: parseConfidenceOverrides(body.confidenceOverrides),
    },
  };
}

function parseConfidenceOverrides(value: unknown): ConfidenceOverrides {
  if (value === undefined) {
    return {};
  }
  const overrides = asRecord(value);
  if (!overrides) {
    throw invalidRequest();
  }
  const { averageSimilarity, patternCount, averageDataQuality } = overrides;
  const isOptionalScore = (score: unknown) =>
    score === undefined ||
    (typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1);
  if (
    !isOptionalScore(averageSimilarity) ||
    !isOptionalScore(averageDataQuality) ||
    !(
      patternCount === undefined ||
      (Number.isInteger(patternCount) &&
        (patternCount as number) >= 0 &&
        (patternCount as number) <= MAX_PATTERN_COUNT_OVERRIDE)
    )
  ) {
    throw invalidRequest();
  }
  return {
    averageSimilarity: averageSimilarity as number | undefined,
    patternCount: patternCount as number | undefined,
    averageDataQuality: averageDataQuality as number | undefined,
  };
}

async function jiraFetch(
  url: URL,
  token: string,
  deadline: number,
  init: RequestInit = {},
): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new RiskAssessmentError(
        'ANALYSIS_TIMEOUT',
        504,
        'The risk assessment timed out.',
      );
    }
    throw new RiskAssessmentError(
      'UPSTREAM_UNAVAILABLE',
      503,
      'Jira is temporarily unavailable.',
    );
  }
}

function successResponse(
  body: RiskAssessmentResponse,
  requestId: string,
  startedAt: number,
  timings: Record<string, number>,
  candidateCount: number,
  visibleCount: number,
  stats?: RiskClassificationStats,
): APIGatewayProxyStructuredResultV2 {
  const encoded = JSON.stringify(body);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_RESPONSE_BYTES) {
    throw internalError();
  }
  console.info('Risk assessment completed', {
    requestId,
    durationMs: Date.now() - startedAt,
    timings,
    candidateCount,
    visibleCount,
    riskCount: body.risks.length,
    status: body.status,
    ...stats,
  });
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: encoded,
  };
}

function jsonResponse(
  statusCode: number,
  body: unknown,
): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function mapError(error: unknown): RiskAssessmentError {
  if (error instanceof RiskAssessmentError) {
    return error;
  }
  if (error instanceof joseErrors.JOSEError) {
    return new RiskAssessmentError('UNAUTHORIZED', 401, 'Invalid invocation.');
  }
  return internalError();
}

function publicMessage(code: RiskErrorCode): string {
  const messages: Record<RiskErrorCode, string> = {
    INVALID_REQUEST: 'The request is invalid.',
    UNAUTHORIZED: 'The request could not be authenticated.',
    FORBIDDEN: 'You do not have access to assess this issue.',
    ISSUE_NOT_FOUND: 'The issue could not be found.',
    UPSTREAM_UNAVAILABLE: 'The assessment service is temporarily unavailable.',
    ANALYSIS_TIMEOUT: 'The risk assessment timed out.',
    INTERNAL_ERROR: 'The risk assessment could not be completed.',
  };
  return messages[code];
}

function jiraFailure(status: number): RiskAssessmentError {
  if (status === 429 || status >= 500) {
    return new RiskAssessmentError(
      'UPSTREAM_UNAVAILABLE',
      503,
      'Jira is temporarily unavailable.',
    );
  }
  return internalError();
}

function invalidRequest(): RiskAssessmentError {
  return new RiskAssessmentError('INVALID_REQUEST', 400, 'Invalid request.');
}

function internalError(): RiskAssessmentError {
  return new RiskAssessmentError(
    'INTERNAL_ERROR',
    500,
    'The risk assessment could not be completed.',
  );
}

function bearerToken(value: string | undefined): string {
  const match = value?.match(/^Bearer (.+)$/i);
  if (!match) {
    throw new RiskAssessmentError('UNAUTHORIZED', 401, 'Missing FIT.');
  }
  return match[1];
}

function requiredHeader(value: string | undefined, name: string): string {
  if (!value) {
    throw new RiskAssessmentError('UNAUTHORIZED', 401, `Missing ${name}.`);
  }
  return value;
}

function validateApiBaseUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'api.atlassian.com') {
    throw new RiskAssessmentError('UNAUTHORIZED', 401, 'Invalid API URL.');
  }
  return value.replace(/\/$/, '');
}

function nestedNameOrKey(value: unknown, property: string): string {
  return requiredJiraString(asRecord(value)?.[property]);
}

function optionalNestedName(value: unknown): string | null {
  const name = asRecord(value)?.name;
  return typeof name === 'string' ? normalizeInline(name) : null;
}

function nestedNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => asRecord(item)?.name)
    .filter((item): item is string => typeof item === 'string')
    .map(normalizeInline)
    .filter(Boolean);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === 'string')
        .map(normalizeInline)
        .filter(Boolean)
    : [];
}

function requiredJiraString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw internalError();
  }
  return value;
}

function asRecord(value: unknown): JsonRecord | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name} environment variable`);
  }
  return value;
}

function integerEnv(name: string, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name} environment variable`);
  }
  return value;
}
