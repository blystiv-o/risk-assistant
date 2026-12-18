import type {
  SearchEvaluationCandidate,
  SearchEvaluationQuery,
} from './search-evaluation';

// Pure metrics for story 3. Kept free of AWS and database imports so the local
// eval script and unit tests can use them.

export type Relation = 'strong' | 'weak' | 'none';

export type LabeledQuery = SearchEvaluationQuery & {
  relation: Relation;
  relevantIssueKeys: string[];
};

export type EvidenceSettings = {
  minimumSimilarity: number;
  analysisLimit: number;
  // Optional experiment D: keep candidates not lower than top-1 − Δ.
  relativeDelta?: number;
};

export type RelevanceMetrics = {
  precision: number | null;
  recall: number | null;
  falseEvidenceRate: number | null;
  averageEvidence: number;
  maxPromptChars: number;
};

export type SimilaritySummary = {
  count: number;
  min: number | null;
  median: number | null;
  max: number | null;
};

const RELATIONS: readonly Relation[] = ['strong', 'weak', 'none'];
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

// Mirrors production: SQL threshold on similarity, then slice to RISK_ANALYSIS_LIMIT.
export function selectEvidence(
  candidates: SearchEvaluationCandidate[],
  settings: EvidenceSettings,
): SearchEvaluationCandidate[] {
  const top = candidates[0]?.similarity ?? 0;
  return candidates
    .filter(
      (item) =>
        item.similarity >= settings.minimumSimilarity &&
        (settings.relativeDelta === undefined ||
          item.similarity >= top - settings.relativeDelta),
    )
    .slice(0, settings.analysisLimit);
}

// Micro-averaged over the whole set, so queries with empty evidence do not break precision.
export function measureRelevance(
  queries: LabeledQuery[],
  candidatesByKey: Map<string, SearchEvaluationCandidate[]>,
  settings: EvidenceSettings,
): RelevanceMetrics {
  let evidenceTotal = 0;
  let relevantInEvidence = 0;
  let relevantTotal = 0;
  let unrelatedQueries = 0;
  let unrelatedWithEvidence = 0;
  let maxPromptChars = 0;
  for (const query of queries) {
    const evidence = selectEvidence(candidatesByKey.get(query.key) ?? [], settings);
    const relevant = new Set(query.relevantIssueKeys);
    evidenceTotal += evidence.length;
    relevantInEvidence += evidence.filter((item) => relevant.has(item.key)).length;
    relevantTotal += relevant.size;
    if (query.relation === 'none') {
      unrelatedQueries += 1;
      unrelatedWithEvidence += evidence.length > 0 ? 1 : 0;
    }
    maxPromptChars = Math.max(
      maxPromptChars,
      evidence.reduce((total, item) => total + item.promptChars, 0),
    );
  }
  return {
    precision: evidenceTotal ? relevantInEvidence / evidenceTotal : null,
    recall: relevantTotal ? relevantInEvidence / relevantTotal : null,
    falseEvidenceRate: unrelatedQueries
      ? unrelatedWithEvidence / unrelatedQueries
      : null,
    averageEvidence: queries.length ? evidenceTotal / queries.length : 0,
    maxPromptChars,
  };
}

export function passesAcceptance(metrics: RelevanceMetrics): boolean {
  return (
    (metrics.precision ?? 0) >= 0.8 &&
    (metrics.recall ?? 0) >= 0.8 &&
    (metrics.falseEvidenceRate ?? 0) <= 0.1
  );
}

export function similarityDistribution(
  queries: LabeledQuery[],
  candidatesByKey: Map<string, SearchEvaluationCandidate[]>,
): {
  relevant: SimilaritySummary;
  irrelevant: SimilaritySummary;
  relevantNotFound: number;
} {
  const relevant: number[] = [];
  const irrelevant: number[] = [];
  let relevantNotFound = 0;
  for (const query of queries) {
    const candidates = candidatesByKey.get(query.key) ?? [];
    const keys = new Set(query.relevantIssueKeys);
    for (const item of candidates) {
      (keys.has(item.key) ? relevant : irrelevant).push(item.similarity);
    }
    relevantNotFound += query.relevantIssueKeys.filter(
      (key) => !candidates.some((item) => item.key === key),
    ).length;
  }
  return {
    relevant: summarize(relevant),
    irrelevant: summarize(irrelevant),
    relevantNotFound,
  };
}

// How often the summary chunk, not a description chunk, gives a bug its similarity.
export function summaryChunkShare(
  queries: LabeledQuery[],
  candidatesByKey: Map<string, SearchEvaluationCandidate[]>,
): { relevant: number | null; irrelevant: number | null } {
  const counts = {
    relevant: { summary: 0, total: 0 },
    irrelevant: { summary: 0, total: 0 },
  };
  for (const query of queries) {
    const keys = new Set(query.relevantIssueKeys);
    for (const item of candidatesByKey.get(query.key) ?? []) {
      const side = keys.has(item.key) ? counts.relevant : counts.irrelevant;
      side.total += 1;
      side.summary += item.matchedChunk === 'summary' ? 1 : 0;
    }
  }
  return {
    relevant: counts.relevant.total ? counts.relevant.summary / counts.relevant.total : null,
    irrelevant: counts.irrelevant.total
      ? counts.irrelevant.summary / counts.irrelevant.total
      : null,
  };
}

export function parseFixture(
  value: unknown,
  requireLabels: boolean,
): LabeledQuery[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      'Fixture must be a non-empty array of labeled queries (story 3, §3.2)',
    );
  }
  const errors: string[] = [];
  const keys = new Set<string>();
  const queries = value.map((item, index) => {
    const query = (item ?? {}) as Partial<LabeledQuery>;
    const name = typeof query.key === 'string' ? query.key : `#${index}`;
    if (typeof query.key !== 'string' || !ISSUE_KEY.test(query.key)) {
      errors.push(`${name}: key must be a Jira issue key`);
    } else if (keys.has(query.key)) {
      errors.push(`${name}: duplicate key`);
    } else {
      keys.add(query.key);
    }
    if (!RELATIONS.includes(query.relation as Relation)) {
      errors.push(`${name}: relation must be one of ${RELATIONS.join(', ')}`);
    }
    for (const field of ['summary', 'issueType', 'status'] as const) {
      if (typeof query[field] !== 'string' || !query[field].trim()) {
        errors.push(`${name}: ${field} is required`);
      }
    }
    if (typeof query.description !== 'string') {
      errors.push(`${name}: description must be a string`);
    }
    for (const field of ['components', 'labels', 'affectedVersions'] as const) {
      if (query[field] !== undefined && !isStringArray(query[field])) {
        errors.push(`${name}: ${field} must be an array of strings`);
      }
    }
    if (!isStringArray(query.relevantIssueKeys)) {
      errors.push(`${name}: relevantIssueKeys must be an array of strings`);
    } else if (requireLabels) {
      if (query.relation === 'strong' && query.relevantIssueKeys.length === 0) {
        errors.push(`${name}: a strong query needs at least one relevant bug`);
      }
      if (query.relation === 'none' && query.relevantIssueKeys.length > 0) {
        errors.push(`${name}: a query without relation cannot have relevant bugs`);
      }
    }
    return query as LabeledQuery;
  });
  if (errors.length > 0) {
    throw new Error(`Invalid fixture:\n${errors.join('\n')}`);
  }
  return queries;
}

function summarize(values: number[]): SimilaritySummary {
  if (values.length === 0) {
    return { count: 0, min: null, median: null, max: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    count: sorted.length,
    min: sorted[0],
    median:
      sorted.length % 2
        ? sorted[middle]
        : (sorted[middle - 1] + sorted[middle]) / 2,
    max: sorted[sorted.length - 1],
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}
