import type { Pool } from 'pg';
import { getDatabasePool } from './database';
import { getOpenAiKey } from './openai';
import {
  calculateDataQuality,
  COMPLETED_BUG_STATUSES,
} from './risk-calculations';
import {
  remainingMilliseconds,
  RiskAssessmentError,
  timeoutSignal,
} from './risk-errors';
import type { CurrentIssue, RiskCandidate } from './risk-types';

const EMBEDDING_MODEL = 'text-embedding-3-small';
const EMBEDDING_DIMENSIONS = 1536;

// `summary-description` drops the metadata lines; story 3 compares both variants.
export type QueryTextVariant = 'full' | 'summary-description';

export type SearchConfig = {
  candidateLimit: number;
  minimumSimilarity: number;
  queryText: QueryTextVariant;
};

type CandidateRow = {
  jira_id: string;
  ticket_key: string;
  project_key: string;
  summary: string;
  priority: string | null;
  status: string;
  components: string[];
  labels: string[];
  affected_versions: string[];
  has_description: boolean;
  time_spent_seconds: number | string | null;
  historical_impact: number | string;
  similarity: number | string;
  relevant_text: string;
};

export function readSearchConfig(): SearchConfig {
  const candidateLimit = integerEnv('RISK_CANDIDATE_LIMIT', 1, 100);
  const minimumSimilarity = numberEnv('RISK_MIN_SIMILARITY', 0, 1);
  const queryText = process.env.RISK_QUERY_TEXT ?? 'full';
  if (queryText !== 'full' && queryText !== 'summary-description') {
    throw new Error('Invalid RISK_QUERY_TEXT environment variable');
  }
  return { candidateLimit, minimumSimilarity, queryText };
}

export function buildIssueEmbeddingText(
  issue: CurrentIssue,
  variant: QueryTextVariant = 'full',
): string {
  const lines = [
    `Summary: ${issue.summary}`,
    issue.description ? `Description: ${issue.description.slice(0, 12_000)}` : '',
  ];
  if (variant === 'full') {
    lines.push(
      `Project: ${issue.projectKey}`,
      `Issue type: ${issue.issueType}`,
      issue.priority ? `Priority: ${issue.priority}` : '',
      `Status: ${issue.status}`,
      listLine('Components', issue.components),
      listLine('Labels', issue.labels),
      listLine('Affected versions', issue.affectedVersions),
    );
  }
  return lines.filter(Boolean).join('\n');
}

export async function findRiskCandidates(
  issue: CurrentIssue,
  config: SearchConfig,
  deadline: number,
): Promise<RiskCandidate[]> {
  const embedding = await createQueryEmbedding(
    buildIssueEmbeddingText(issue, config.queryText),
    deadline,
  );
  const pool = await getDatabasePool();
  return searchCandidates(pool, issue, embedding, config, deadline);
}

export async function searchCandidates(
  pool: Pool,
  issue: CurrentIssue,
  embedding: number[],
  config: SearchConfig,
  deadline: number,
): Promise<RiskCandidate[]> {
  remainingMilliseconds(deadline);
  const vector = `[${embedding.join(',')}]`;
  const client = await pool.connect().catch(() => {
    throw new RiskAssessmentError(
      'UPSTREAM_UNAVAILABLE',
      503,
      'The risk data store is temporarily unavailable.',
    );
  });
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('statement_timeout', $1, true)", [
      String(remainingMilliseconds(deadline)),
    ]);
    const result = await client.query<CandidateRow>(
      `WITH ranked_chunks AS (
         SELECT t.jira_id, t.ticket_key, t.project_key, t.summary, t.priority,
                t.status, t.components, t.labels, t.affected_versions,
                t.description IS NOT NULL AND btrim(t.description) <> ''
                  AS has_description,
                t.time_spent_seconds, t.historical_impact,
                tc.content,
                1 - (tc.embedding <=> $1::vector) AS similarity
         FROM ticket_chunks tc
         JOIN tickets t ON t.id = tc.ticket_id
         WHERE t.index_status = 'ready'
           AND t.indexed_text_hash = t.text_hash
           AND t.jira_id <> $2
           AND lower(btrim(t.status)) = ANY($8::text[])
           AND t.historical_impact IS NOT NULL
       ), ranked_tickets AS (
         SELECT jira_id, ticket_key, project_key, summary, priority, status,
                components, labels, affected_versions, has_description,
                time_spent_seconds, historical_impact,
                MAX(similarity) AS similarity,
                (ARRAY_AGG(content ORDER BY similarity DESC))[1] AS relevant_text
         FROM ranked_chunks
         WHERE similarity >= $3
         GROUP BY jira_id, ticket_key, project_key, summary, priority, status,
                  components, labels, affected_versions, has_description,
                  time_spent_seconds, historical_impact
       )
       SELECT * FROM ranked_tickets
       ORDER BY similarity DESC,
                (project_key = $4) DESC,
                (components && $5::text[]) DESC,
                (labels && $6::text[]) DESC,
                (affected_versions && $7::text[]) DESC,
                ticket_key ASC
       LIMIT $9`,
      [
        vector,
        issue.id,
        config.minimumSimilarity,
        issue.projectKey,
        issue.components,
        issue.labels,
        issue.affectedVersions,
        [...COMPLETED_BUG_STATUSES],
        config.candidateLimit,
      ],
    );
    await client.query('COMMIT');
    return result.rows.map((row) => {
      const timeSpentSeconds =
        row.time_spent_seconds === null
          ? null
          : Number(row.time_spent_seconds);
      return {
        jiraId: row.jira_id,
        key: row.ticket_key,
        projectKey: row.project_key,
        summary: row.summary,
        priority: row.priority,
        status: row.status,
        components: row.components,
        labels: row.labels,
        affectedVersions: row.affected_versions,
        similarity: Number(row.similarity),
        relevantText: row.relevant_text.slice(0, 1_500),
        historicalImpact: Number(row.historical_impact),
        dataQuality: calculateDataQuality({
          hasDescription: row.has_description,
          priority: row.priority,
          timeSpentSeconds,
        }),
        hasDescription: row.has_description,
        timeSpentSeconds,
      };
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (Date.now() >= deadline) {
      throw new RiskAssessmentError(
        'ANALYSIS_TIMEOUT',
        504,
        'The risk assessment timed out.',
      );
    }
    throw new RiskAssessmentError(
      'UPSTREAM_UNAVAILABLE',
      503,
      'The risk data store is temporarily unavailable.',
    );
  } finally {
    client.release();
  }
}

export async function createQueryEmbedding(
  input: string,
  deadline: number,
): Promise<number[]> {
  const apiKey = await getOpenAiKey();
  let response: Response;
  try {
    response = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: EMBEDDING_MODEL,
        dimensions: EMBEDDING_DIMENSIONS,
        input,
      }),
      signal: timeoutSignal(deadline),
    });
  } catch (error) {
    if (isAbort(error)) {
      throw new RiskAssessmentError(
        'ANALYSIS_TIMEOUT',
        504,
        'The risk assessment timed out.',
      );
    }
    throw unavailable();
  }
  console.info('External request completed', {
    service: 'OpenAI',
    operation: 'embedding',
    status: response.status,
  });
  if (response.status === 429 || response.status >= 500) {
    throw unavailable();
  }
  if (!response.ok) {
    throw new RiskAssessmentError(
      'INTERNAL_ERROR',
      500,
      'The risk assessment could not be completed.',
    );
  }
  const body = (await response.json()) as {
    data?: Array<{ embedding?: number[] }>;
  };
  const embedding = body.data?.[0]?.embedding;
  if (!embedding || embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new RiskAssessmentError(
      'INTERNAL_ERROR',
      500,
      'The risk assessment could not be completed.',
    );
  }
  return embedding;
}

function listLine(label: string, values: string[]): string {
  return values.length ? `${label}: ${values.join(', ')}` : '';
}

function integerEnv(name: string, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name} environment variable`);
  }
  return value;
}

function numberEnv(name: string, min: number, max: number): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid ${name} environment variable`);
  }
  return value;
}

function unavailable(): RiskAssessmentError {
  return new RiskAssessmentError(
    'UPSTREAM_UNAVAILABLE',
    503,
    'OpenAI is temporarily unavailable.',
  );
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}
