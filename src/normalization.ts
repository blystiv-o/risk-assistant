import { createHash } from 'node:crypto';
import {
  calculateHistoricalImpact,
  isCompletedBugStatus,
} from './risk-calculations';

type JsonRecord = Record<string, unknown>;

export type NormalizedTicket = {
  jiraId: string;
  ticketKey: string;
  projectKey: string;
  summary: string;
  description: string | null;
  priority: string | null;
  status: string;
  timeSpentSeconds: number | null;
  historicalImpact: number | null;
  components: string[];
  labels: string[];
  affectedVersions: string[];
  createdAt: string;
  updatedAt: string;
  contentHash: string;
  textHash: string;
};

export function normalizeJiraIssue(issue: JsonRecord): NormalizedTicket {
  const fields = requiredRecord(issue.fields, 'fields');
  const project = requiredRecord(fields.project, 'fields.project');
  const issueType = requiredRecord(fields.issuetype, 'fields.issuetype');
  const issueTypeId = requiredString(issueType.id, 'fields.issuetype.id');

  if (issueTypeId !== requiredEnv('JIRA_BUG_ISSUE_TYPE_ID')) {
    throw new NotBugError();
  }

  const descriptionText = normalizeWhitespace(adfToPlainText(fields.description));
  const priority = optionalNestedName(fields.priority);
  const status = requiredString(
    requiredRecord(fields.status, 'fields.status').name,
    'fields.status.name',
  );
  const timeSpentSeconds = timeSpentFrom(fields);
  const normalized = {
    jiraId: requiredString(issue.id, 'id'),
    ticketKey: requiredString(issue.key, 'key'),
    projectKey: requiredString(project.key, 'fields.project.key'),
    summary: normalizeInline(requiredString(fields.summary, 'fields.summary')),
    description: descriptionText || null,
    priority,
    status,
    timeSpentSeconds,
    historicalImpact: isCompletedBugStatus(status)
      ? calculateHistoricalImpact(priority, timeSpentSeconds)
      : null,
    components: normalizedNames(fields.components),
    labels: normalizedStrings(fields.labels),
    affectedVersions: normalizedNames(fields.versions),
    createdAt: normalizeTimestamp(fields.created, 'fields.created'),
    updatedAt: normalizeTimestamp(fields.updated, 'fields.updated'),
  };

  const textHash = sha256(
    canonicalJson({
      version: 1,
      summary: normalized.summary,
      description: normalized.description,
    }),
  );
  const contentHash = sha256(
    canonicalJson({ version: 1, ...normalized }),
  );

  return { ...normalized, contentHash, textHash };
}

export class NotBugError extends Error {}

export function adfToPlainText(value: unknown): string {
  if (!isRecord(value)) {
    return '';
  }
  return renderAdfNode(value);
}

function renderAdfNode(node: JsonRecord): string {
  const type = typeof node.type === 'string' ? node.type : '';
  if (type === 'text') {
    return typeof node.text === 'string' ? node.text : '';
  }
  if (type === 'hardBreak') {
    return '\n';
  }

  const children = Array.isArray(node.content)
    ? node.content.filter(isRecord).map(renderAdfNode).join('')
    : '';
  const blockTypes = new Set([
    'blockquote',
    'bulletList',
    'codeBlock',
    'heading',
    'listItem',
    'orderedList',
    'paragraph',
    'rule',
  ]);

  return blockTypes.has(type) ? `${children}\n\n` : children;
}

export function normalizeWhitespace(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[\t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeInline(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizedNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return stableUnique(
    value
      .filter(isRecord)
      .map((item) => item.name)
      .filter((name): name is string => typeof name === 'string')
      .map(normalizeInline)
      .filter(Boolean),
  );
}

function normalizedStrings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return stableUnique(
    value
      .filter((item): item is string => typeof item === 'string')
      .map(normalizeInline)
      .filter(Boolean),
  );
}

function stableUnique(values: string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function optionalNestedName(value: unknown): string | null {
  return isRecord(value) && typeof value.name === 'string'
    ? normalizeInline(value.name)
    : null;
}

function timeSpentFrom(fields: JsonRecord): number | null {
  const direct = optionalNonNegativeNumber(fields.timespent);
  if (direct !== null) {
    return direct;
  }
  const timeTracking = isRecord(fields.timetracking)
    ? fields.timetracking
    : undefined;
  return optionalNonNegativeNumber(timeTracking?.timeSpentSeconds);
}

function optionalNonNegativeNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || number < 0) {
    return null;
  }
  return Math.round(number);
}

function normalizeTimestamp(value: unknown, name: string): string {
  const text = requiredString(value, name);
  const timestamp = new Date(text);
  if (Number.isNaN(timestamp.valueOf())) {
    throw new Error(`Invalid ${name}`);
  }
  return timestamp.toISOString();
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

function requiredRecord(value: unknown, name: string): JsonRecord {
  if (!isRecord(value)) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name} environment variable`);
  }
  return value;
}
