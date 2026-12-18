import assert from 'node:assert/strict';
import test from 'node:test';
import { encode } from 'gpt-tokenizer/encoding/cl100k_base';
import { createChunks } from '../src/chunking';
import { normalizeJiraIssue, NotBugError } from '../src/normalization';

process.env.JIRA_BUG_ISSUE_TYPE_ID = '10005';

test('normalizes Jira Bug fields and ADF deterministically', () => {
  const ticket = normalizeJiraIssue(issueFixture());

  assert.equal(ticket.jiraId, '10042');
  assert.equal(ticket.ticketKey, 'RISK-42');
  assert.equal(ticket.summary, 'Payment fails intermittently');
  assert.equal(ticket.description, 'Observed in checkout\n\nRetry succeeds');
  assert.deepEqual(ticket.components, ['API', 'Checkout']);
  assert.deepEqual(ticket.labels, ['production', 'regression']);
  assert.deepEqual(ticket.affectedVersions, ['1.9', '2.0']);
  assert.equal(ticket.timeSpentSeconds, 72_000);
  assert.equal(ticket.historicalImpact, null);
  assert.match(ticket.contentHash, /^[a-f0-9]{64}$/);
  assert.match(ticket.textHash, /^[a-f0-9]{64}$/);
});

test('calculates historical impact when a Bug reaches In QA or Done', () => {
  for (const status of ['In QA', 'Done', '已完成']) {
    const issue = issueFixture();
    const fields = issue.fields as Record<string, unknown>;
    fields.status = { name: status };

    const ticket = normalizeJiraIssue(issue);

    assert.ok(ticket.historicalImpact !== null);
    assert.ok(Math.abs(ticket.historicalImpact - 0.808) < 0.001);
  }
});

test('rejects issues that are not the configured Bug type', () => {
  const issue = issueFixture();
  const fields = issue.fields as Record<string, unknown>;
  fields.issuetype = { id: '10003', name: 'Task' };

  assert.throws(() => normalizeJiraIssue(issue), NotBugError);
});

test('chunks descriptions at 600 tokens with overlap', () => {
  const ticket = normalizeJiraIssue(issueFixture());
  ticket.description = Array.from(
    { length: 1_400 },
    (_, index) => `token${index}`,
  ).join(' ');

  const chunks = createChunks(ticket);
  const descriptionChunks = chunks.filter(
    (chunk) => chunk.type === 'description',
  );

  assert.ok(descriptionChunks.length > 1);
  assert.ok(
    descriptionChunks.every((chunk) => encode(chunk.content).length <= 600),
  );
  assert.equal(chunks[0].type, 'summary');
});

function issueFixture(): Record<string, unknown> {
  return {
    id: '10042',
    key: 'RISK-42',
    fields: {
      summary: '  Payment   fails intermittently ',
      description: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Observed in checkout' }],
          },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Retry succeeds' }],
          },
        ],
      },
      issuetype: { id: '10005', name: 'Bug' },
      project: { key: 'RISK' },
      priority: { name: 'High' },
      status: { name: 'Open' },
      timetracking: { timeSpentSeconds: 72_000 },
      components: [
        { name: 'Checkout' },
        { name: 'API' },
        { name: 'API' },
      ],
      labels: ['regression', 'production', 'production'],
      versions: [{ name: '2.0' }, { name: '1.9' }],
      created: '2026-09-19T10:00:00.000+0000',
      updated: '2026-09-20T10:00:00.000+0000',
    },
  };
}
