import type { Handler } from 'aws-lambda';
import { getDatabasePool } from './database';
import { promptCandidate } from './risk-generation';
import {
  buildIssueEmbeddingText,
  createQueryEmbedding,
  searchCandidates,
  type QueryTextVariant,
} from './risk-search';
import type { CurrentIssue } from './risk-types';

// Dev-only: returns raw search results for labeled queries, without a threshold and without the LLM.
const MAX_CANDIDATES = 50;
const QUERY_DEADLINE_MS = 20_000;

export type SearchEvaluationQuery = {
  key: string;
  summary: string;
  description: string;
  issueType: string;
  status: string;
  priority?: string | null;
  components?: string[];
  labels?: string[];
  affectedVersions?: string[];
};

export type SearchEvaluationEvent = {
  queries: SearchEvaluationQuery[];
  textVariants: QueryTextVariant[];
};

export type SearchEvaluationCandidate = {
  key: string;
  similarity: number;
  promptChars: number;
  // Which indexed chunk gave the maximum similarity.
  matchedChunk: 'summary' | 'description';
};

export type SearchEvaluationResult = {
  key: string;
  textVariant: QueryTextVariant;
  candidates: SearchEvaluationCandidate[];
};

export const handler: Handler<
  SearchEvaluationEvent,
  { results: SearchEvaluationResult[] }
> = async (event) => {
  const pool = await getDatabasePool();
  const results: SearchEvaluationResult[] = [];
  for (const query of event.queries) {
    const issue: CurrentIssue = {
      id: '',
      key: query.key,
      summary: query.summary,
      description: query.description,
      projectKey: query.key.split('-')[0],
      issueType: query.issueType,
      priority: query.priority ?? null,
      status: query.status,
      components: query.components ?? [],
      labels: query.labels ?? [],
      affectedVersions: query.affectedVersions ?? [],
    };
    for (const textVariant of event.textVariants) {
      const deadline = Date.now() + QUERY_DEADLINE_MS;
      const embedding = await createQueryEmbedding(
        buildIssueEmbeddingText(issue, textVariant),
        deadline,
      );
      const candidates = await searchCandidates(
        pool,
        issue,
        embedding,
        {
          candidateLimit: MAX_CANDIDATES + 1,
          minimumSimilarity: 0,
          queryText: textVariant,
        },
        deadline,
      );
      results.push({
        key: query.key,
        textVariant,
        candidates: candidates
          // The fixture has no Jira id, so a query that is itself an indexed bug is dropped by key.
          .filter((candidate) => candidate.key !== query.key)
          .slice(0, MAX_CANDIDATES)
          .map((candidate) => ({
            key: candidate.key,
            similarity: candidate.similarity,
            promptChars: JSON.stringify(promptCandidate(candidate)).length,
            // The summary chunk is indexed as the plain summary text.
            matchedChunk:
              candidate.relevantText === candidate.summary ? 'summary' : 'description',
          })),
      });
    }
  }
  return { results };
};
