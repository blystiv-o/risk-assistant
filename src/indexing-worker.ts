import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import type { PoolClient } from 'pg';
import { createChunks, type TextChunk } from './chunking';
import { getDatabasePool } from './database';
import {
  normalizeJiraIssue,
  NotBugError,
  type NormalizedTicket,
} from './normalization';

const TOKEN_TABLE_NAME = requiredEnv('TOKEN_TABLE_NAME');
const OPENAI_SECRET_ARN = requiredEnv('OPENAI_SECRET_ARN');
const EMBEDDING_MODEL = 'text-embedding-3-small';
const EMBEDDING_DIMENSIONS = 1536;

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secrets = new SecretsManagerClient({});
let openAiKey: string | undefined;

type IndexingCommand = {
  version: 1;
  installationId: string;
  apiBaseUrl: string;
  eventType: string;
  issueId: string;
  issueKey?: string;
  timestamp: string;
  idempotencyKey: string;
};

type CachedToken = {
  systemToken: string;
  apiBaseUrl: string;
  expiresAt: number;
};

type OpenAiEmbeddingResponse = {
  data?: Array<{ index?: number; embedding?: number[] }>;
};

export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = [];

  for (const record of event.Records) {
    try {
      await processRecord(record);
    } catch (error) {
      const command = safeCommand(record.body);
      const errorCode = classifyError(error);
      console.error('Indexing command failed', {
        messageId: record.messageId,
        issueId: command?.issueId,
        eventType: command?.eventType,
        errorCode,
        reason: safeErrorMessage(error),
      });

      if (Number(record.attributes.ApproximateReceiveCount) >= 5 && command) {
        await markFailed(command.issueId, errorCode);
      }
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
}

async function processRecord(record: SQSRecord): Promise<void> {
  const command = parseCommand(record.body);

  if (command.eventType === 'avi:jira:deleted:issue') {
    await deleteTicket(command.issueId);
    return;
  }

  const cachedToken = await getCachedToken(command.installationId);
  if (cachedToken.apiBaseUrl !== command.apiBaseUrl) {
    throw new Error('TOKEN_CONTEXT_MISMATCH');
  }

  const issue = await fetchJiraIssue(
    cachedToken.apiBaseUrl,
    cachedToken.systemToken,
    command.issueId,
  );
  if (!issue) {
    await deleteTicket(command.issueId);
    return;
  }

  let ticket: NormalizedTicket;
  try {
    ticket = normalizeJiraIssue(issue);
  } catch (error) {
    if (error instanceof NotBugError) {
      await deleteTicket(command.issueId);
      return;
    }
    throw error;
  }

  const prepared = await upsertCanonicalTicket(ticket);
  if (!prepared.needsIndexing) {
    return;
  }

  const chunks = createChunks(ticket);
  const embeddings = await createEmbeddings(chunks.map((chunk) => chunk.content));
  await publishChunks(prepared.ticketId, ticket.textHash, chunks, embeddings);

  console.info('Jira Bug indexed', {
    issueId: ticket.jiraId,
    issueKey: ticket.ticketKey,
    chunkCount: chunks.length,
  });
}

async function getCachedToken(installationId: string): Promise<CachedToken> {
  const response = await dynamo.send(
    new GetCommand({
      TableName: TOKEN_TABLE_NAME,
      Key: { installationId },
      ConsistentRead: true,
    }),
  );
  const item = response.Item;
  if (
    !item ||
    typeof item.systemToken !== 'string' ||
    typeof item.apiBaseUrl !== 'string' ||
    typeof item.expiresAt !== 'number' ||
    item.expiresAt <= Math.floor(Date.now() / 1000) + 30
  ) {
    throw new Error('JIRA_TOKEN_UNAVAILABLE');
  }
  return item as CachedToken;
}

async function fetchJiraIssue(
  apiBaseUrl: string,
  token: string,
  issueId: string,
): Promise<Record<string, unknown> | null> {
  const url = new URL(
    `${apiBaseUrl}/rest/api/3/issue/${encodeURIComponent(issueId)}`,
  );
  url.searchParams.set(
    'fields',
    [
      'summary',
      'description',
      'issuetype',
      'project',
      'priority',
      'status',
      'timetracking',
      'timespent',
      'components',
      'labels',
      'versions',
      'created',
      'updated',
    ].join(','),
  );

  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`JIRA_HTTP_${response.status}`);
  }
  return (await response.json()) as Record<string, unknown>;
}

async function upsertCanonicalTicket(
  ticket: NormalizedTicket,
): Promise<{ ticketId: string; needsIndexing: boolean }> {
  const pool = await getDatabasePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const existingResult = await client.query<{
      id: string;
      content_hash: string;
      text_hash: string;
      updated_at: Date;
    }>(
      `SELECT id, content_hash, text_hash, updated_at
       FROM tickets WHERE jira_id = $1 FOR UPDATE`,
      [ticket.jiraId],
    );
    const existing = existingResult.rows[0];

    if (existing && existing.updated_at > new Date(ticket.updatedAt)) {
      await client.query('COMMIT');
      return { ticketId: existing.id, needsIndexing: false };
    }

    if (existing?.content_hash === ticket.contentHash) {
      await client.query(
        'UPDATE tickets SET synced_at = now() WHERE id = $1',
        [existing.id],
      );
      await client.query('COMMIT');
      return { ticketId: existing.id, needsIndexing: false };
    }

    const needsIndexing = !existing || existing.text_hash !== ticket.textHash;
    const values = ticketValues(ticket);
    let ticketId: string;

    if (!existing) {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO tickets (
          jira_id, ticket_key, project_key, summary, description, priority,
          status, components, labels, affected_versions, story_points,
          time_spent_seconds, historical_impact,
          historical_impact_calculated_at,
          created_at, updated_at, content_hash, text_hash, index_status
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL,
          $11, $12::double precision,
          CASE WHEN $12::double precision IS NULL THEN NULL ELSE now() END,
          $13, $14, $15, $16, 'pending'
        ) RETURNING id`,
        values,
      );
      ticketId = inserted.rows[0].id;
    } else {
      await client.query(
        `UPDATE tickets SET
          ticket_key = $2,
          project_key = $3,
          summary = $4,
          description = $5,
          priority = $6,
          status = $7,
          components = $8,
          labels = $9,
          affected_versions = $10,
          story_points = NULL,
          time_spent_seconds = $11,
          historical_impact = $12::double precision,
          historical_impact_calculated_at = CASE
            WHEN $12::double precision IS NULL THEN NULL
            ELSE now()
          END,
          created_at = $13,
          updated_at = $14,
          content_hash = $15,
          text_hash = $16,
          index_status = CASE WHEN text_hash <> $16 THEN 'pending' ELSE index_status END,
          indexed_text_hash = CASE WHEN text_hash <> $16 THEN NULL ELSE indexed_text_hash END,
          index_error_code = NULL,
          synced_at = now()
        WHERE jira_id = $1`,
        values,
      );
      ticketId = existing.id;
    }

    await client.query('COMMIT');
    return { ticketId, needsIndexing };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function ticketValues(ticket: NormalizedTicket): unknown[] {
  return [
    ticket.jiraId,
    ticket.ticketKey,
    ticket.projectKey,
    ticket.summary,
    ticket.description,
    ticket.priority,
    ticket.status,
    ticket.components,
    ticket.labels,
    ticket.affectedVersions,
    ticket.timeSpentSeconds,
    ticket.historicalImpact,
    ticket.createdAt,
    ticket.updatedAt,
    ticket.contentHash,
    ticket.textHash,
  ];
}

async function createEmbeddings(input: string[]): Promise<number[][]> {
  const apiKey = await getOpenAiKey();
  const response = await fetch('https://api.openai.com/v1/embeddings', {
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
    signal: AbortSignal.timeout(45_000),
  });

  if (!response.ok) {
    throw new Error(`OPENAI_HTTP_${response.status}`);
  }

  const body = (await response.json()) as OpenAiEmbeddingResponse;
  const embeddings = [...(body.data ?? [])]
    .sort((left, right) => Number(left.index) - Number(right.index))
    .map((item) => item.embedding);
  if (
    embeddings.length !== input.length ||
    embeddings.some(
      (embedding) =>
        !embedding || embedding.length !== EMBEDDING_DIMENSIONS,
    )
  ) {
    throw new Error('OPENAI_INVALID_EMBEDDINGS');
  }
  return embeddings as number[][];
}

async function getOpenAiKey(): Promise<string> {
  if (openAiKey) {
    return openAiKey;
  }
  const response = await secrets.send(
    new GetSecretValueCommand({ SecretId: OPENAI_SECRET_ARN }),
  );
  if (!response.SecretString) {
    throw new Error('OPENAI_SECRET_EMPTY');
  }
  openAiKey = response.SecretString;
  return openAiKey;
}

async function publishChunks(
  ticketId: string,
  textHash: string,
  chunks: TextChunk[],
  embeddings: number[][],
): Promise<void> {
  const pool = await getDatabasePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const current = await client.query<{ text_hash: string }>(
      'SELECT text_hash FROM tickets WHERE id = $1 FOR UPDATE',
      [ticketId],
    );
    if (current.rows[0]?.text_hash !== textHash) {
      await client.query('ROLLBACK');
      return;
    }

    await client.query('DELETE FROM ticket_chunks WHERE ticket_id = $1', [
      ticketId,
    ]);
    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      await insertChunk(client, ticketId, textHash, chunk, embeddings[index]);
    }
    await client.query(
      `UPDATE tickets SET
        indexed_text_hash = text_hash,
        index_status = 'ready',
        index_error_code = NULL
      WHERE id = $1`,
      [ticketId],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function insertChunk(
  client: PoolClient,
  ticketId: string,
  textHash: string,
  chunk: TextChunk,
  embedding: number[],
): Promise<void> {
  await client.query(
    `INSERT INTO ticket_chunks (
      ticket_id, chunk_type, chunk_index, content, content_hash,
      ticket_text_hash, chunker_version, embedding_model, embedding
    ) VALUES ($1, $2, $3, $4, $5, $6, 'chunker-v1', $7, $8::vector)`,
    [
      ticketId,
      chunk.type,
      chunk.index,
      chunk.content,
      chunk.contentHash,
      textHash,
      EMBEDDING_MODEL,
      `[${embedding.join(',')}]`,
    ],
  );
}

async function deleteTicket(jiraId: string): Promise<void> {
  const pool = await getDatabasePool();
  await pool.query('DELETE FROM tickets WHERE jira_id = $1', [jiraId]);
}

async function markFailed(jiraId: string, errorCode: string): Promise<void> {
  const pool = await getDatabasePool();
  await pool.query(
    `UPDATE tickets SET index_status = 'failed', index_error_code = $2
     WHERE jira_id = $1`,
    [jiraId, errorCode],
  );
}

function parseCommand(body: string): IndexingCommand {
  const value = JSON.parse(body) as Partial<IndexingCommand>;
  if (
    value.version !== 1 ||
    !value.installationId ||
    !value.apiBaseUrl ||
    !value.eventType ||
    !value.issueId ||
    !value.timestamp ||
    !value.idempotencyKey
  ) {
    throw new Error('INVALID_COMMAND');
  }
  return value as IndexingCommand;
}

function safeCommand(body: string): IndexingCommand | undefined {
  try {
    return parseCommand(body);
  } catch {
    return undefined;
  }
}

function classifyError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'UNKNOWN';
  if (/^(JIRA|OPENAI|TOKEN|INVALID)_/.test(message)) {
    return message.slice(0, 80);
  }
  return 'INTERNAL_ERROR';
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : 'UNKNOWN';
  return message.replace(/[\r\n]+/g, ' ').slice(0, 200);
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name} environment variable`);
  }
  return value;
}
