import assert from 'node:assert/strict';
import test from 'node:test';
import type { SearchEvaluationCandidate } from '../src/search-evaluation';
import {
  measureRelevance,
  parseFixture,
  passesAcceptance,
  selectEvidence,
  similarityDistribution,
  summaryChunkShare,
  type LabeledQuery,
  type Relation,
} from '../src/search-relevance';

test('selects evidence by absolute threshold, relative threshold and limit', () => {
  const candidates = [
    candidate('A-1', 0.74),
    candidate('A-2', 0.7),
    candidate('A-3', 0.6),
    candidate('A-4', 0.45),
  ];

  assert.deepEqual(keys(selectEvidence(candidates, { minimumSimilarity: 0.5, analysisLimit: 10 })), ['A-1', 'A-2', 'A-3']);
  assert.deepEqual(keys(selectEvidence(candidates, { minimumSimilarity: 0.5, analysisLimit: 2 })), ['A-1', 'A-2']);
  assert.deepEqual(
    keys(selectEvidence(candidates, { minimumSimilarity: 0.4, analysisLimit: 10, relativeDelta: 0.05 })),
    ['A-1', 'A-2'],
  );
});

test('micro-averages precision and recall and counts false evidence for unrelated queries', () => {
  const queries = [
    query('Q-1', 'strong', ['A-1', 'A-2']),
    query('Q-2', 'weak', []),
    query('Q-3', 'none', []),
    query('Q-4', 'none', []),
  ];
  const candidates = new Map([
    ['Q-1', [candidate('A-1', 0.8), candidate('A-3', 0.7), candidate('A-2', 0.5)]],
    ['Q-2', [candidate('A-1', 0.45)]],
    ['Q-3', [candidate('A-4', 0.62)]],
    ['Q-4', [candidate('A-4', 0.3)]],
  ]);

  const metrics = measureRelevance(queries, candidates, { minimumSimilarity: 0.6, analysisLimit: 10 });

  // Evidence: Q-1 → A-1, A-3; Q-3 → A-4.
  assert.equal(metrics.precision, 1 / 3);
  assert.equal(metrics.recall, 1 / 2);
  assert.equal(metrics.falseEvidenceRate, 1 / 2);
  assert.equal(metrics.averageEvidence, 3 / 4);
  assert.equal(metrics.maxPromptChars, 200);
  assert.equal(passesAcceptance(metrics), false);
  assert.equal(
    passesAcceptance(measureRelevance(queries, candidates, { minimumSimilarity: 0.8, analysisLimit: 10 })),
    false,
  );
  assert.equal(
    passesAcceptance({ precision: 0.8, recall: 0.8, falseEvidenceRate: 0.1, averageEvidence: 1, maxPromptChars: 0 }),
    true,
  );
});

test('reports precision as unknown when no query has evidence', () => {
  const metrics = measureRelevance(
    [query('Q-1', 'none', [])],
    new Map([['Q-1', [candidate('A-1', 0.3)]]]),
    { minimumSimilarity: 0.5, analysisLimit: 10 },
  );

  assert.equal(metrics.precision, null);
  assert.equal(metrics.recall, null);
  assert.equal(metrics.falseEvidenceRate, 0);
});

test('summarizes similarity of relevant and not relevant pairs', () => {
  const distribution = similarityDistribution(
    [query('Q-1', 'strong', ['A-1', 'A-2', 'A-9'])],
    new Map([['Q-1', [candidate('A-1', 0.8), candidate('A-3', 0.5), candidate('A-2', 0.6), candidate('A-4', 0.4)]]]),
  );

  assert.deepEqual(distribution.relevant, { count: 2, min: 0.6, median: 0.7, max: 0.8 });
  assert.deepEqual(distribution.irrelevant, { count: 2, min: 0.4, median: 0.45, max: 0.5 });
  assert.equal(distribution.relevantNotFound, 1);
});

test('counts how often the summary chunk gives the similarity', () => {
  const share = summaryChunkShare(
    [query('Q-1', 'strong', ['A-1', 'A-2']), query('Q-2', 'none', [])],
    new Map([
      ['Q-1', [candidate('A-1', 0.8, 'summary'), candidate('A-2', 0.7), candidate('A-3', 0.6, 'summary')]],
      ['Q-2', [candidate('A-3', 0.3)]],
    ]),
  );

  assert.deepEqual(share, { relevant: 0.5, irrelevant: 0.5 });
  assert.deepEqual(summaryChunkShare([query('Q-1', 'none', [])], new Map()), { relevant: null, irrelevant: null });
});

test('rejects fixtures without labels only when labels are required', () => {
  const unlabeled = [query('Q-1', 'strong', [])];

  assert.throws(() => parseFixture([], false), /non-empty/);
  assert.throws(() => parseFixture(unlabeled, true), /strong query needs at least one relevant bug/);
  assert.throws(() => parseFixture([query('Q-2', 'none', ['A-1'])], true), /without relation/);
  assert.throws(() => parseFixture([{ key: 'bad' }], false), /key must be a Jira issue key/);
  assert.equal(parseFixture(unlabeled, false).length, 1);
});

function query(key: string, relation: Relation, relevantIssueKeys: string[]): LabeledQuery {
  return {
    key,
    relation,
    summary: `Summary ${key}`,
    description: `Description ${key}`,
    issueType: 'Story',
    status: 'To Do',
    relevantIssueKeys,
  };
}

function candidate(
  key: string,
  similarity: number,
  matchedChunk: SearchEvaluationCandidate['matchedChunk'] = 'description',
): SearchEvaluationCandidate {
  return { key, similarity, promptChars: 100, matchedChunk };
}

function keys(items: SearchEvaluationCandidate[]): string[] {
  return items.map((item) => item.key);
}
