import assert from 'node:assert/strict';
import test from 'node:test';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import type {
  CurrentIssue,
  RiskAssessmentResponse,
} from '../src/risk-types';

process.env.APP_ID = 'app-id';
process.env.APP_ARI = 'ari:cloud:ecosystem::app/app-id';
process.env.EXPECTED_INSTALLATION_ID = 'installation-id';
process.env.RISK_ANALYSIS_LIMIT = '10';
process.env.RISK_CANDIDATE_LIMIT = '20';
process.env.RISK_MIN_SIMILARITY = '0.4';

test('handler returns insufficient context without search or generation', async () => {
  const { createRiskAssessmentHandler } = await import('../src/risk-assessment');
  let searched = false;
  const handler = createRiskAssessmentHandler({
    ...baseDependencies(),
    fetchCurrentIssue: async () => currentIssue('Too short'),
    findCandidates: async () => {
      searched = true;
      return [];
    },
  });

  const response = await handler(requestEvent(), {} as never, () => undefined);
  const body = JSON.parse(response.body ?? '') as RiskAssessmentResponse;
  assert.equal(response.statusCode, 200);
  assert.equal(body.status, 'insufficient_context');
  assert.equal(searched, false);
});

test('handler returns insufficient data before model generation', async () => {
  const { createRiskAssessmentHandler } = await import('../src/risk-assessment');
  let generated = false;
  const handler = createRiskAssessmentHandler({
    ...baseDependencies(),
    fetchCurrentIssue: async () => currentIssue('x'.repeat(50)),
    findCandidates: async () => [],
    generate: async () => {
      generated = true;
      throw new Error('Model generation is not expected');
    },
  });

  const response = await handler(requestEvent(), {} as never, () => undefined);
  const body = JSON.parse(response.body ?? '') as RiskAssessmentResponse;
  assert.equal(response.statusCode, 200);
  assert.equal(body.status, 'insufficient_data');
  assert.equal(generated, false);
});

test('handler authenticates before parsing an invalid body', async () => {
  const { createRiskAssessmentHandler } = await import('../src/risk-assessment');
  const handler = createRiskAssessmentHandler(baseDependencies());
  const event = requestEvent();
  delete event.headers.authorization;
  event.body = '{}';

  const response = await handler(event, {} as never, () => undefined);
  const body = JSON.parse(response.body ?? '') as {
    error: { code: string };
  };
  assert.equal(response.statusCode, 401);
  assert.equal(body.error.code, 'UNAUTHORIZED');
});

for (const saturation of [0, 11, '2', null]) {
  test(`handler rejects saturation ${JSON.stringify(saturation)}`, async () => {
    const { createRiskAssessmentHandler } = await import('../src/risk-assessment');
    const handler = createRiskAssessmentHandler(baseDependencies());
    const event = requestEvent();
    event.body = JSON.stringify({ issueId: '10042', issueKey: 'RISK-42', saturation });

    const response = await handler(event, {} as never, () => undefined);
    assert.equal(response.statusCode, 400);
  });
}

for (const confidenceSaturation of [0, 11, '2', null]) {
  test(`handler rejects confidenceSaturation ${JSON.stringify(confidenceSaturation)}`, async () => {
    const { createRiskAssessmentHandler } = await import('../src/risk-assessment');
    const handler = createRiskAssessmentHandler(baseDependencies());
    const event = requestEvent();
    event.body = JSON.stringify({ issueId: '10042', issueKey: 'RISK-42', confidenceSaturation });

    const response = await handler(event, {} as never, () => undefined);
    assert.equal(response.statusCode, 400);
  });
}

for (const [saturation, confidenceSaturation, expected] of [
  [1, 10, { saturation: { risk: 1, confidence: 10 }, confidenceOverrides: {} }],
  [10, 1, { saturation: { risk: 10, confidence: 1 }, confidenceOverrides: {} }],
  [undefined, undefined, { saturation: { risk: 2, confidence: 2 }, confidenceOverrides: {} }],
] as const) {
  test(`handler passes saturation ${String(saturation)}/${String(confidenceSaturation)} to generation`, async () => {
    const { createRiskAssessmentHandler } = await import('../src/risk-assessment');
    let received: unknown;
    const handler = createRiskAssessmentHandler({
      ...baseDependencies(),
      findCandidates: async () => [{} as never],
      filterVisibleCandidates: async (_url: string, _token: string, found: never[]) => found,
      generate: async (_issue, _candidates, _deadline, saturationParameters) => {
        received = saturationParameters;
        throw new Error('stop after capture');
      },
    });
    const event = requestEvent();
    event.body = JSON.stringify({
      issueId: '10042',
      issueKey: 'RISK-42',
      saturation,
      confidenceSaturation,
    });

    await handler(event, {} as never, () => undefined);
    assert.deepEqual(received, expected);
  });
}

for (const confidenceOverrides of [
  null,
  [],
  { averageSimilarity: 1.1 },
  { averageDataQuality: -0.1 },
  { patternCount: 1.5 },
  { patternCount: 101 },
  { averageSimilarity: '0.5' },
]) {
  test(`handler rejects confidenceOverrides ${JSON.stringify(confidenceOverrides)}`, async () => {
    const { createRiskAssessmentHandler } = await import('../src/risk-assessment');
    const handler = createRiskAssessmentHandler(baseDependencies());
    const event = requestEvent();
    event.body = JSON.stringify({ issueId: '10042', issueKey: 'RISK-42', confidenceOverrides });

    const response = await handler(event, {} as never, () => undefined);
    assert.equal(response.statusCode, 400);
  });
}

test('handler passes confidence overrides to generation', async () => {
  const { createRiskAssessmentHandler } = await import('../src/risk-assessment');
  let received: unknown;
  const handler = createRiskAssessmentHandler({
    ...baseDependencies(),
    findCandidates: async () => [{} as never],
    filterVisibleCandidates: async (_url: string, _token: string, found: never[]) => found,
    generate: async (_issue, _candidates, _deadline, parameters) => {
      received = parameters;
      throw new Error('stop after capture');
    },
  });
  const event = requestEvent();
  event.body = JSON.stringify({
    issueId: '10042',
    issueKey: 'RISK-42',
    confidenceOverrides: { averageSimilarity: 0.5, patternCount: 0 },
  });

  await handler(event, {} as never, () => undefined);
  assert.deepEqual(received, {
    saturation: { risk: 2, confidence: 2 },
    confidenceOverrides: { averageSimilarity: 0.5, patternCount: 0, averageDataQuality: undefined },
  });
});

function baseDependencies() {
  return {
    validateFit: async () => ({
      app: {
        id: process.env.APP_ARI,
        installationId: process.env.EXPECTED_INSTALLATION_ID,
        apiBaseUrl: 'https://api.atlassian.com/ex/jira/cloud-id',
        module: { key: 'risk-assessment', type: 'core:endpoint' },
      },
      context: {
        extension: {
          type: 'jira:issuePanel',
          moduleKey: 'risk-assessment-panel',
          issue: { id: '10042', key: 'RISK-42' },
        },
      },
    }),
    fetchCurrentIssue: async () => currentIssue('x'.repeat(50)),
    findCandidates: async () => [],
    filterVisibleCandidates: async () => [],
    generate: async () => {
      throw new Error('Model generation is not expected');
    },
    now: () => new Date('2026-09-21T10:00:00.000Z'),
    requestId: () => 'request-1',
  };
}

function currentIssue(description: string): CurrentIssue {
  return {
    id: '10042',
    key: 'RISK-42',
    summary: 'Change payment synchronization',
    description,
    projectKey: 'RISK',
    issueType: 'Task',
    priority: 'High',
    status: 'Open',
    components: ['Payments'],
    labels: [],
    affectedVersions: [],
  };
}

function requestEvent(): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: '/v1/risks/evaluate',
    rawQueryString: '',
    headers: {
      authorization: 'Bearer fit',
      'x-forge-oauth-user': 'user-token',
    },
    requestContext: {
      accountId: 'account',
      apiId: 'api',
      domainName: 'example.com',
      domainPrefix: 'example',
      http: {
        method: 'POST',
        path: '/v1/risks/evaluate',
        protocol: 'HTTP/1.1',
        sourceIp: '127.0.0.1',
        userAgent: 'test',
      },
      requestId: 'request',
      routeKey: '$default',
      stage: '$default',
      time: '21/Sep/2026:10:00:00 +0000',
      timeEpoch: 0,
    },
    body: JSON.stringify({ issueId: '10042', issueKey: 'RISK-42' }),
    isBase64Encoded: false,
  };
}
