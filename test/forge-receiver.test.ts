import assert from 'node:assert/strict';
import test from 'node:test';

Object.assign(process.env, {
  APP_ID: 'app-id',
  APP_ARI: 'app-ari',
  EXPECTED_INSTALLATION_ID: 'installation-id',
  INDEXING_QUEUE_URL: 'https://sqs.example/queue',
  TOKEN_TABLE_NAME: 'tokens',
});

test('takes the issue from issue events and worklog events', async () => {
  const { jiraEventIssue } = await import('../src/forge-receiver');

  assert.deepEqual(
    jiraEventIssue({ eventType: 'avi:jira:updated:issue', issue: { id: '10021', key: 'SCRUM-21' } }),
    { issueId: '10021', issueKey: 'SCRUM-21' },
  );
  assert.deepEqual(
    jiraEventIssue({ eventType: 'avi:jira:created:worklog', worklog: { id: '1', issueId: '10021' } }),
    { issueId: '10021' },
  );
  assert.deepEqual(
    jiraEventIssue({ eventType: 'avi:jira:deleted:worklog', worklog: { id: '1', issueId: 10021 } }),
    { issueId: '10021' },
  );
  assert.throws(() => jiraEventIssue({ eventType: 'avi:jira:created:worklog', worklog: {} }), /worklog.issueId/);
});
