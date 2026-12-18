import type { Handler } from 'aws-lambda';
import { getDatabasePool } from './database';

const migrationSql = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  jira_id TEXT NOT NULL UNIQUE,
  ticket_key TEXT NOT NULL UNIQUE,
  project_key TEXT NOT NULL,
  summary TEXT NOT NULL,
  description TEXT,
  priority TEXT,
  status TEXT NOT NULL,
  components TEXT[] NOT NULL DEFAULT '{}',
  labels TEXT[] NOT NULL DEFAULT '{}',
  affected_versions TEXT[] NOT NULL DEFAULT '{}',
  story_points NUMERIC CHECK (story_points IS NULL OR story_points >= 0),
  time_spent_seconds BIGINT
    CHECK (time_spent_seconds IS NULL OR time_spent_seconds >= 0),
  historical_impact DOUBLE PRECISION
    CHECK (historical_impact IS NULL OR historical_impact BETWEEN 0 AND 1),
  historical_impact_calculated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  content_hash TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  index_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (index_status IN ('pending', 'ready', 'failed')),
  indexed_text_hash TEXT,
  index_error_code TEXT,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE tickets
  ADD COLUMN IF NOT EXISTS time_spent_seconds BIGINT,
  ADD COLUMN IF NOT EXISTS historical_impact DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS historical_impact_calculated_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tickets_time_spent_seconds_check'
      AND conrelid = 'tickets'::regclass
  ) THEN
    ALTER TABLE tickets
      ADD CONSTRAINT tickets_time_spent_seconds_check
      CHECK (time_spent_seconds IS NULL OR time_spent_seconds >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tickets_historical_impact_check'
      AND conrelid = 'tickets'::regclass
  ) THEN
    ALTER TABLE tickets
      ADD CONSTRAINT tickets_historical_impact_check
      CHECK (historical_impact IS NULL OR historical_impact BETWEEN 0 AND 1);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS ticket_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  chunk_type TEXT NOT NULL CHECK (chunk_type IN ('summary', 'description')),
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  ticket_text_hash TEXT NOT NULL,
  chunker_version TEXT NOT NULL CHECK (chunker_version = 'chunker-v1'),
  embedding_model TEXT NOT NULL
    CHECK (embedding_model = 'text-embedding-3-small'),
  embedding vector(1536) NOT NULL,
  embedded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ticket_id, chunk_type, chunk_index)
);

CREATE INDEX IF NOT EXISTS tickets_project_status_idx
  ON tickets (project_key, status);
CREATE INDEX IF NOT EXISTS tickets_updated_at_idx
  ON tickets (updated_at DESC);
CREATE INDEX IF NOT EXISTS tickets_components_idx
  ON tickets USING gin (components);
CREATE INDEX IF NOT EXISTS tickets_labels_idx
  ON tickets USING gin (labels);
CREATE INDEX IF NOT EXISTS tickets_affected_versions_idx
  ON tickets USING gin (affected_versions);
CREATE INDEX IF NOT EXISTS tickets_index_status_idx
  ON tickets (index_status);
CREATE INDEX IF NOT EXISTS ticket_chunks_ticket_id_idx
  ON ticket_chunks (ticket_id);
CREATE INDEX IF NOT EXISTS ticket_chunks_embedding_idx
  ON ticket_chunks USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
`;

type MigrationEvent = {
  verifyIssueKey?: string;
};

export const handler: Handler<MigrationEvent> = async (event) => {
  const pool = await getDatabasePool();
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query(migrationSql);
    await client.query('COMMIT');

    const counts = await client.query<{
      ticket_count: string;
      chunk_count: string;
    }>(
      `SELECT
        (SELECT count(*) FROM tickets)::text AS ticket_count,
        (SELECT count(*) FROM ticket_chunks)::text AS chunk_count`,
    );
    const verification = event.verifyIssueKey
      ? await client.query<{
          ticket_key: string;
          index_status: string;
          index_current: boolean;
          chunk_count: string;
        }>(
          `SELECT
            t.ticket_key,
            t.index_status,
            t.indexed_text_hash = t.text_hash AS index_current,
            count(c.id)::text AS chunk_count
          FROM tickets t
          LEFT JOIN ticket_chunks c ON c.ticket_id = t.id
          WHERE t.ticket_key = $1
          GROUP BY t.id`,
          [event.verifyIssueKey],
        )
      : undefined;

    return {
      migrated: true,
      tickets: Number(counts.rows[0].ticket_count),
      chunks: Number(counts.rows[0].chunk_count),
      verification: verification?.rows[0] ?? null,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
};
