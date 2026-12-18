import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import type { QueryTextVariant } from '../src/risk-search';
import type {
  SearchEvaluationCandidate,
  SearchEvaluationEvent,
  SearchEvaluationResult,
} from '../src/search-evaluation';
import {
  measureRelevance,
  parseFixture,
  passesAcceptance,
  selectEvidence,
  similarityDistribution,
  summaryChunkShare,
  type EvidenceSettings,
  type LabeledQuery,
  type RelevanceMetrics,
} from '../src/search-relevance';

// Story 3: `npm run eval:search` prints metric tables for every variant;
// `npm run eval:search -- --candidates` prints ranked bugs per query to help labeling.

const FIXTURE_PATH = resolve('test/fixtures/search-relevance.json');
const FUNCTION_NAME =
  process.env.SEARCH_EVALUATION_FUNCTION ?? 'risk-assistant-dev-search-evaluation';
const TEXT_VARIANTS: QueryTextVariant[] = ['full', 'summary-description'];
const THRESHOLDS = Array.from({ length: 13 }, (_, index) =>
  round(0.4 + index * 0.025),
);
const ANALYSIS_LIMITS = [10, 15, 20];
const RELATIVE_DELTAS = [0.025, 0.05, 0.075, 0.1, 0.15];
const CANDIDATES_TO_SHOW = 20;

type CandidatesByKey = Map<string, SearchEvaluationCandidate[]>;
type Row = {
  textVariant: QueryTextVariant;
  settings: EvidenceSettings;
  metrics: RelevanceMetrics;
};

async function main(): Promise<void> {
  const showCandidates = process.argv.includes('--candidates');
  const queries = parseFixture(
    JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')),
    !showCandidates,
  );
  const results = await invokeSearch(queries);
  const byVariant = new Map<QueryTextVariant, CandidatesByKey>(
    TEXT_VARIANTS.map((variant) => [
      variant,
      new Map(
        results
          .filter((result) => result.textVariant === variant)
          .map((result) => [result.key, result.candidates]),
      ),
    ]),
  );
  if (showCandidates) {
    printCandidates(queries, byVariant);
    return;
  }

  console.log('## Similarity distribution\n');
  table(
    ['Text', 'Relevant pairs: n, min / median / max', 'Not relevant pairs: n, min / median / max', 'Relevant not in top 50', 'Summary chunk wins: relevant / not relevant'],
    TEXT_VARIANTS.map((variant) => {
      const candidates = candidatesFor(byVariant, variant);
      const distribution = similarityDistribution(queries, candidates);
      const chunkShare = summaryChunkShare(queries, candidates);
      return [
        variant,
        summary(distribution.relevant),
        summary(distribution.irrelevant),
        distribution.relevantNotFound,
        `${format(chunkShare.relevant)} / ${format(chunkShare.irrelevant)}`,
      ];
    }),
  );

  const best = new Map<QueryTextVariant, Row>();
  for (const variant of TEXT_VARIANTS) {
    const candidates = candidatesFor(byVariant, variant);
    const rows = THRESHOLDS.flatMap((minimumSimilarity) =>
      ANALYSIS_LIMITS.map((analysisLimit) =>
        row(variant, queries, candidates, { minimumSimilarity, analysisLimit }),
      ),
    );
    best.set(variant, [...rows].sort(compareRows)[0]);
  }

  console.log(`## A, B. RISK_MIN_SIMILARITY and query text, RISK_ANALYSIS_LIMIT = ${ANALYSIS_LIMITS[0]}\n`);
  table(
    ['Text', 'Threshold', ...METRIC_HEADERS],
    TEXT_VARIANTS.flatMap((variant) =>
      THRESHOLDS.map((minimumSimilarity) => {
        const result = row(variant, queries, candidatesFor(byVariant, variant), {
          minimumSimilarity,
          analysisLimit: ANALYSIS_LIMITS[0],
        });
        return [variant, minimumSimilarity, ...metricCells(result.metrics)];
      }),
    ),
  );

  console.log('## C. RISK_ANALYSIS_LIMIT at the best threshold of each text variant\n');
  table(
    ['Text', 'Threshold', 'Limit', ...METRIC_HEADERS, 'Max prompt chars of bugs'],
    TEXT_VARIANTS.flatMap((variant) => {
      const { minimumSimilarity } = (best.get(variant) as Row).settings;
      return ANALYSIS_LIMITS.map((analysisLimit) => {
        const result = row(variant, queries, candidatesFor(byVariant, variant), {
          minimumSimilarity,
          analysisLimit,
        });
        return [
          variant,
          minimumSimilarity,
          analysisLimit,
          ...metricCells(result.metrics),
          result.metrics.maxPromptChars,
        ];
      });
    }),
  );

  console.log('## D. Relative threshold (top-1 − Δ) at the best setting of each text variant\n');
  table(
    ['Text', 'Threshold', 'Limit', 'Δ', ...METRIC_HEADERS],
    TEXT_VARIANTS.flatMap((variant) => {
      const { settings } = best.get(variant) as Row;
      return RELATIVE_DELTAS.map((relativeDelta) => {
        const result = row(variant, queries, candidatesFor(byVariant, variant), {
          ...settings,
          relativeDelta,
        });
        return [
          variant,
          settings.minimumSimilarity,
          settings.analysisLimit,
          relativeDelta,
          ...metricCells(result.metrics),
        ];
      });
    }),
  );

  const overall = [...best.values()].sort(compareRows)[0];
  const candidates = candidatesFor(byVariant, overall.textVariant);
  console.log(
    `## Best setting: RISK_QUERY_TEXT = ${overall.textVariant}, RISK_MIN_SIMILARITY = ${overall.settings.minimumSimilarity}, RISK_ANALYSIS_LIMIT = ${overall.settings.analysisLimit}, acceptance ${passesAcceptance(overall.metrics) ? 'passed' : 'NOT passed'}\n`,
  );
  table(
    ['Query', 'Relation', 'Evidence', 'Relevant in evidence', 'Evidence keys (✓ relevant)'],
    queries.map((query) => {
      const relevant = new Set(query.relevantIssueKeys);
      const evidence = selectEvidence(
        candidates.get(query.key) ?? [],
        overall.settings,
      );
      const hits = evidence.filter((item) => relevant.has(item.key)).length;
      return [
        query.key,
        query.relation,
        evidence.length,
        `${hits} / ${relevant.size}`,
        evidence.map((item) => `${item.key}${relevant.has(item.key) ? ' ✓' : ''}`).join(', ') || '—',
      ];
    }),
  );
}

const METRIC_HEADERS = ['Precision', 'Recall', 'False evidence rate', 'Avg evidence', 'Pass'];

async function invokeSearch(
  queries: LabeledQuery[],
): Promise<SearchEvaluationResult[]> {
  const event: SearchEvaluationEvent = {
    // Labels stay local; the Lambda only needs the issue text.
    queries: queries.map(({ relation: _relation, relevantIssueKeys: _labels, ...query }) => query),
    textVariants: TEXT_VARIANTS,
  };
  const client = new LambdaClient({
    region: process.env.AWS_REGION ?? 'eu-central-1',
  });
  const response = await client.send(
    new InvokeCommand({
      FunctionName: FUNCTION_NAME,
      Payload: Buffer.from(JSON.stringify(event)),
    }),
  );
  const payload = Buffer.from(response.Payload ?? []).toString('utf8');
  if (response.FunctionError) {
    throw new Error(`${FUNCTION_NAME} failed: ${payload}`);
  }
  return (JSON.parse(payload) as { results: SearchEvaluationResult[] }).results;
}

function printCandidates(
  queries: LabeledQuery[],
  byVariant: Map<QueryTextVariant, CandidatesByKey>,
): void {
  console.log('(s) marks bugs whose similarity comes from the summary chunk, ✓ marks labeled relevant bugs.\n');
  for (const query of queries) {
    const relevant = new Set(query.relevantIssueKeys);
    console.log(`## ${query.key} · ${query.relation} · ${query.summary}\n`);
    for (const variant of TEXT_VARIANTS) {
      const candidates = (candidatesFor(byVariant, variant).get(query.key) ?? []).slice(
        0,
        CANDIDATES_TO_SHOW,
      );
      console.log(
        `- ${variant}: ${candidates
          .map((item) => `${item.key} ${item.similarity.toFixed(3)}${item.matchedChunk === 'summary' ? ' (s)' : ''}${relevant.has(item.key) ? ' ✓' : ''}`)
          .join(', ') || '—'}`,
      );
    }
    console.log();
  }
}

function row(
  textVariant: QueryTextVariant,
  queries: LabeledQuery[],
  candidates: CandidatesByKey,
  settings: EvidenceSettings,
): Row {
  return {
    textVariant,
    settings,
    metrics: measureRelevance(queries, candidates, settings),
  };
}

// Passing rows first, then by F1; ties go to the stricter threshold and the smaller limit.
function compareRows(a: Row, b: Row): number {
  return (
    Number(passesAcceptance(b.metrics)) - Number(passesAcceptance(a.metrics)) ||
    f1(b.metrics) - f1(a.metrics) ||
    b.settings.minimumSimilarity - a.settings.minimumSimilarity ||
    a.settings.analysisLimit - b.settings.analysisLimit
  );
}

function f1(metrics: RelevanceMetrics): number {
  const precision = metrics.precision ?? 0;
  const recall = metrics.recall ?? 0;
  return precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
}

function candidatesFor(
  byVariant: Map<QueryTextVariant, CandidatesByKey>,
  variant: QueryTextVariant,
): CandidatesByKey {
  return byVariant.get(variant) ?? new Map();
}

function metricCells(metrics: RelevanceMetrics): string[] {
  return [
    format(metrics.precision),
    format(metrics.recall),
    format(metrics.falseEvidenceRate),
    metrics.averageEvidence.toFixed(1),
    passesAcceptance(metrics) ? '✓' : '',
  ];
}

function summary(value: {
  count: number;
  min: number | null;
  median: number | null;
  max: number | null;
}): string {
  return `${value.count}, ${format(value.min, 3)} / ${format(value.median, 3)} / ${format(value.max, 3)}`;
}

function table(headers: string[], rows: Array<Array<string | number>>): void {
  console.log(`| ${headers.join(' | ')} |`);
  console.log(`|${headers.map(() => '---').join('|')}|`);
  for (const cells of rows) {
    console.log(`| ${cells.join(' | ')} |`);
  }
  console.log();
}

function format(value: number | null, digits = 2): string {
  return value === null ? '—' : value.toFixed(digits);
}

function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
