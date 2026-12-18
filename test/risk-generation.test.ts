import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OUTPUT_SCHEMA,
  hydrateRiskAssessment,
  validateGeneratedAssessment,
} from '../src/risk-generation';
import type {
  GeneratedDefectCluster,
  GeneratedRisk,
  RiskCandidate,
} from '../src/risk-types';

test('calculates one overall score from all evidence, not only from risk areas', () => {
  const { assessment, stats } = hydrateRiskAssessment(
    {
      defectClusters: [
        cluster('edge-case', ['A-1']),
        cluster('write-path', ['A-2']),
        cluster('timeout', ['A-3']),
      ],
      risks: [
        risk('low-risk', ['edge-case']),
        { ...risk('high-risk', ['write-path']), recommendations: ['Check duplicate delivery.'] },
      ],
    },
    [
      candidate('A-1', 0.7, 0.2),
      candidate('A-2', 0.9, 0.9),
      candidate('A-3', 0.8, 0.9),
    ],
  );

  assert.deepEqual(assessment.risks.map((item) => item.id), [
    'low-risk',
    'high-risk',
  ]);
  assert.deepEqual(assessment.risks[1].relatedIssues, [
    {
      key: 'A-2',
      summary: 'Summary A-2',
      url: '/browse/A-2',
      similarity: 0.9,
      historicalImpact: 0.9,
    },
  ]);
  assert.deepEqual(assessment.risks[1].recommendations, [
    'Check duplicate delivery.',
  ]);
  assert.equal(assessment.risks[1].regressionScenarios, undefined);
  assert.deepEqual(
    assessment.calculationDebug.evidence.map((item) => item.key),
    ['A-1', 'A-2', 'A-3'],
  );
  assert.deepEqual(
    assessment.otherRelatedIssues.map((item) => item.key),
    ['A-3'],
  );
  assert.deepEqual(assessment.unclassifiedIssueKeys, []);
  assert.equal(assessment.independentDefectClusterCount, 3);
  assert.equal(assessment.riskScore, 0.541);
  assert.equal(assessment.riskLevel, 'medium');
  assert.equal(assessment.confidenceScore, 0.621);
  assert.equal(assessment.confidence, 'medium');
  assert.deepEqual(stats, {
    evidenceCount: 3,
    clusterCount: 3,
    unclassifiedCount: 0,
    duplicateAssignmentCount: 0,
    unattachedClusterCount: 1,
  });
});

test('puts bugs skipped by the model into one unclassified cluster', () => {
  const { assessment, stats } = hydrateRiskAssessment(
    {
      defectClusters: [cluster('one', ['A-1'])],
      risks: [risk('risk', ['one'])],
    },
    [candidate('A-1', 0.7), candidate('A-2', 0.6), candidate('A-3', 0.5)],
  );

  assert.deepEqual(assessment.unclassifiedIssueKeys, ['A-2', 'A-3']);
  assert.equal(assessment.independentDefectClusterCount, 2);
  assert.equal(assessment.calculationDebug.evidenceCount, 3);
  assert.deepEqual(
    assessment.otherRelatedIssues.map((item) => item.key),
    ['A-2', 'A-3'],
  );
  assert.equal(stats.unclassifiedCount, 2);
});

test('keeps a bug assigned to several clusters only in the first one', () => {
  const { assessment, stats } = hydrateRiskAssessment(
    {
      defectClusters: [
        cluster('one', ['A-1', 'A-2']),
        cluster('two', ['A-2']),
        cluster('three', ['A-2', 'A-3']),
      ],
      risks: [risk('first', ['one']), risk('second', ['two', 'three'])],
    },
    [candidate('A-1', 0.7), candidate('A-2', 0.6), candidate('A-3', 0.5)],
  );

  assert.deepEqual(
    assessment.risks.map((item) => item.relatedIssues.map((issue) => issue.key)),
    [['A-1', 'A-2'], ['A-3']],
  );
  // Cluster "two" became empty and is dropped.
  assert.equal(assessment.independentDefectClusterCount, 2);
  assert.equal(stats.duplicateAssignmentCount, 2);
});

test('ignores unknown issue keys, unknown cluster ids and repeated cluster use', () => {
  const { assessment, stats } = hydrateRiskAssessment(
    {
      defectClusters: [
        cluster('one', ['UNKNOWN-1', 'A-1']),
        cluster('ghost', ['UNKNOWN-2']),
        cluster('two', ['A-2']),
      ],
      risks: [
        risk('first', ['missing', 'one']),
        risk('only-unknown', ['ghost', 'missing']),
        risk('repeat', ['one']),
        risk('second', ['one', 'two']),
      ],
    },
    [candidate('A-1', 0.7), candidate('A-2', 0.6)],
  );

  assert.deepEqual(
    assessment.risks.map((item) => [
      item.id,
      item.relatedIssues.map((issue) => issue.key),
    ]),
    [
      ['first', ['A-1']],
      ['second', ['A-2']],
    ],
  );
  assert.equal(assessment.independentDefectClusterCount, 2);
  assert.deepEqual(assessment.otherRelatedIssues, []);
  assert.equal(stats.unattachedClusterCount, 0);
});

test('calculates scores when the model returns no risk areas', () => {
  const { assessment } = hydrateRiskAssessment(
    { defectClusters: [cluster('one', ['A-1', 'A-2'])], risks: [] },
    [candidate('A-1', 0.8, 0.9), candidate('A-2', 0.6, 0.5)],
  );

  assert.deepEqual(assessment.risks, []);
  assert.equal(assessment.independentDefectClusterCount, 1);
  assert.ok(assessment.riskScore > 0);
  assert.ok(assessment.confidenceScore > 0);
  assert.equal(assessment.calculationDebug.evidenceCount, 2);
  assert.deepEqual(
    assessment.otherRelatedIssues.map((item) => item.key),
    ['A-1', 'A-2'],
  );
});

test('does not expose irrelevantIssueKeys in the schema or the result', () => {
  const { assessment } = hydrateRiskAssessment(
    { defectClusters: [cluster('one', ['A-1'])], risks: [] },
    [candidate('A-1', 0.7)],
  );

  assert.equal(JSON.stringify(OUTPUT_SCHEMA).includes('irrelevantIssueKeys'), false);
  assert.equal('irrelevantIssueKeys' in assessment, false);
});

test('accepts more clusters in one area than the number of areas', () => {
  const keys = ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7'];
  const generated = validateGeneratedAssessment({
    defectClusters: keys.map((key) => cluster(`cluster-${key}`, [key])),
    risks: [risk('auth', keys.map((key) => `cluster-${key}`))],
  });

  const { assessment } = hydrateRiskAssessment(
    generated,
    keys.map((key) => candidate(key, 0.7)),
  );
  assert.equal(assessment.independentDefectClusterCount, 7);
  assert.equal(assessment.risks[0].relatedIssues.length, 7);
});

test('rejects a response that breaks the schema shape', () => {
  assert.throws(
    () => validateGeneratedAssessment({ risks: [] }),
    /invalid response/,
  );
  assert.throws(
    () =>
      validateGeneratedAssessment({
        defectClusters: [{ id: 'one', pattern: 'One', relatedIssueKeys: [1] }],
        risks: [],
      }),
    /invalid response/,
  );
});

function cluster(id: string, relatedIssueKeys: string[]): GeneratedDefectCluster {
  return { id, pattern: `Pattern ${id}`, relatedIssueKeys };
}

function risk(id: string, clusterIds: string[]): GeneratedRisk {
  return {
    id,
    title: `Title ${id}`,
    summary: `Summary ${id}`,
    relevance: `Relevance ${id}`,
    clusterIds,
    recommendations: [],
    regressionScenarios: [],
  };
}

function candidate(
  key: string,
  similarity: number,
  historicalImpact = 0.8,
): RiskCandidate {
  return {
    jiraId: key.replace(/\D/g, ''),
    key,
    projectKey: 'A',
    summary: `Summary ${key}`,
    priority: 'High',
    status: 'Done',
    components: [],
    labels: [],
    affectedVersions: [],
    similarity,
    relevantText: 'Relevant historical text',
    historicalImpact,
    dataQuality: 1,
    hasDescription: true,
    timeSpentSeconds: 3_600,
  };
}
