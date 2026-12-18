import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateDataQuality,
  calculateHistoricalImpact,
  calculateRiskScores,
  isCompletedBugStatus,
  levelForScore,
} from '../src/risk-calculations';
import type { RiskCandidate } from '../src/risk-types';

test('calculates the documented historical impact example', () => {
  const impact = calculateHistoricalImpact('High', 20 * 3_600);

  assert.ok(impact !== null);
  assert.ok(Math.abs(impact - 0.808) < 0.001);
});

test('recognizes In QA and Done as completed statuses', () => {
  assert.equal(isCompletedBugStatus('In QA'), true);
  assert.equal(isCompletedBugStatus(' done '), true);
  assert.equal(isCompletedBugStatus('已完成'), true);
  assert.equal(isCompletedBugStatus('Closed'), false);
});

test('calculates data quality from description, priority, and time tracking', () => {
  assert.equal(
    calculateDataQuality({
      hasDescription: true,
      priority: 'High',
      timeSpentSeconds: 3_600,
    }),
    1,
  );
  assert.equal(
    calculateDataQuality({
      hasDescription: true,
      priority: 'High',
      timeSpentSeconds: null,
    }),
    2 / 3,
  );
});

test('calculates documented risk and confidence examples', () => {
  const scores = calculateRiskScores(
    [
      candidate('EF-101', 0.92, 0.85, 0.9),
      candidate('EF-212', 0.82, 0.7, 0.9),
      candidate('EF-351', 0.74, 0.76, 0.9),
    ],
    3,
  );

  assert.equal(scores.riskScore, 0.601);
  assert.equal(scores.riskLevel, 'medium');
  assert.equal(scores.confidenceScore, 0.578);
  assert.equal(scores.confidenceLevel, 'medium');
  assert.equal(scores.calculationDebug.evidenceCount, 3);
  assert.ok(Math.abs(scores.calculationDebug.similaritySum - 2.48) < 0.0001);
  assert.ok(
    Math.abs(scores.calculationDebug.weightedImpactSum - 1.9184) < 0.0001,
  );
  assert.ok(
    Math.abs(scores.calculationDebug.weightedHistoricalImpact - 0.7735) <
      0.0001,
  );
  assert.ok(
    Math.abs(scores.calculationDebug.averageSimilarity - 0.8267) < 0.0001,
  );
  assert.equal(scores.calculationDebug.averageDataQuality, 0.9);
  assert.equal(scores.calculationDebug.evidence[0].key, 'EF-101');
  assert.equal(scores.calculationDebug.evidence[0].weightedImpact, 0.782);
});

test('uses the documented score thresholds', () => {
  assert.equal(levelForScore(0.399), 'low');
  assert.equal(levelForScore(0.4), 'medium');
  assert.equal(levelForScore(0.649), 'medium');
  assert.equal(levelForScore(0.65), 'high');
});

function candidate(
  key: string,
  similarity: number,
  historicalImpact: number,
  dataQuality: number,
): RiskCandidate {
  return {
    jiraId: key,
    key,
    projectKey: 'EF',
    summary: key,
    priority: 'High',
    status: 'Done',
    components: ['Sync'],
    labels: [],
    affectedVersions: [],
    similarity,
    relevantText: 'Relevant historical text',
    historicalImpact,
    dataQuality,
    hasDescription: true,
    timeSpentSeconds: 3_600,
  };
}

test('applies a configurable risk saturation t', () => {
  const evidence = [candidate('EF-101', 0.92, 0.85, 0.9)];
  const fast = calculateRiskScores(evidence, 3, params({ risk: 1, confidence: 2 }));
  const slow = calculateRiskScores(evidence, 3, params({ risk: 10, confidence: 2 }));

  assert.equal(fast.calculationDebug.riskSaturation, 1);
  assert.ok(Math.abs(fast.calculationDebug.clusterMultiplier - (1 - Math.exp(-3))) < 1e-9);
  assert.ok(Math.abs(slow.calculationDebug.clusterMultiplier - (1 - Math.exp(-0.3))) < 1e-9);
  assert.ok(slow.riskScore < fast.riskScore);
  assert.equal(slow.confidenceScore, fast.confidenceScore);
  assert.equal(calculateRiskScores(evidence, 3).calculationDebug.riskSaturation, 2);
});

test('applies a configurable confidence saturation τc independently of risk', () => {
  const evidence = [candidate('EF-101', 0.92, 0.85, 0.9)];
  const fast = calculateRiskScores(evidence, 3, params({ risk: 2, confidence: 1 }));
  const slow = calculateRiskScores(evidence, 3, params({ risk: 2, confidence: 10 }));

  assert.equal(fast.calculationDebug.confidenceSaturation, 1);
  assert.ok(Math.abs(fast.calculationDebug.confidenceMultiplier - (1 - Math.exp(-3))) < 1e-9);
  assert.ok(Math.abs(slow.calculationDebug.confidenceMultiplier - (1 - Math.exp(-0.3))) < 1e-9);
  assert.ok(slow.confidenceScore < fast.confidenceScore);
  assert.equal(slow.riskScore, fast.riskScore);
  assert.equal(calculateRiskScores(evidence, 3).calculationDebug.confidenceSaturation, 2);
});

test('confidence overrides replace S̄, m and Q for Confidence only', () => {
  const evidence = [candidate('EF-101', 0.92, 0.85, 0.9)];
  const actual = calculateRiskScores(evidence, 3);
  const overridden = calculateRiskScores(evidence, 3, {
    saturation: { risk: 2, confidence: 2 },
    confidenceOverrides: { averageSimilarity: 0.5, patternCount: 6, averageDataQuality: 0.4 },
  });

  assert.deepEqual(overridden.calculationDebug.confidenceInputs, {
    averageSimilarity: 0.5,
    patternCount: 6,
    averageDataQuality: 0.4,
  });
  assert.equal(overridden.confidenceScore, Math.round(0.5 * (1 - Math.exp(-3)) * 0.4 * 1000) / 1000);
  assert.equal(overridden.riskScore, actual.riskScore);
  assert.deepEqual(actual.calculationDebug.confidenceInputs, {
    averageSimilarity: 0.92,
    patternCount: 3,
    averageDataQuality: 0.9,
  });
});

test('confidence grows monotonically with each factor', () => {
  const evidence = [candidate('EF-101', 0.92, 0.85, 0.9)];
  const score = (confidenceOverrides: Record<string, number>) =>
    calculateRiskScores(evidence, 3, {
      saturation: { risk: 2, confidence: 2 },
      confidenceOverrides,
    }).confidenceScore;
  assert.ok(score({ averageSimilarity: 0.3 }) < score({ averageSimilarity: 0.8 }));
  assert.ok(score({ patternCount: 1 }) < score({ patternCount: 4 }));
  assert.ok(score({ averageDataQuality: 1 / 3 }) < score({ averageDataQuality: 1 }));
});

function params(saturation: { risk: number; confidence: number }) {
  return { saturation, confidenceOverrides: {} };
}
