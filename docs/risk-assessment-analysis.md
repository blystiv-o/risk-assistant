# Risk assessment: how it works and what to fix

Analysis date: 2026-11-29. Sources: the code in this repository, the deployed
`RiskAssistantDev` stack (AWS profile `jira`, `eu-central-1`), CloudWatch logs,
and the indexed bug table in RDS (read-only queries).

## Summary

Risk assessment searches the Jira bug history for bugs similar to the ticket
being viewed. An LLM only groups those bugs into defect patterns and writes the
explanations. The Risk and Confidence numbers come from a fixed formula in the
backend.

The live system is healthy and its scores repeat across runs. The main weakness
is in the formula: the risk level depends mostly on how many separate defect
patterns the LLM finds, and much less on how severe the past bugs were.

## How it works

### Indexing (background)

1. A Jira issue or worklog event fires a Forge trigger
   ([manifest.yml](../manifest.yml)).
2. [forge-receiver.ts](../src/forge-receiver.ts) validates the Forge token,
   caches the system token in DynamoDB and puts the event on SQS.
3. [indexing-worker.ts](../src/indexing-worker.ts):
   - fetches the issue and keeps only issue type Bug (id `10005`);
   - computes each completed bug's **historical impact Hᵢ** once, at indexing
     time ([normalization.ts](../src/normalization.ts));
   - splits summary and description into chunks of up to 600 tokens with a
     75-token overlap ([chunking.ts](../src/chunking.ts));
   - stores `text-embedding-3-small` embeddings (1536 dimensions) in Postgres
     with pgvector.

### Assessment (on click, 22 s budget)

The issue panel calls [risk-assessment.ts](../src/risk-assessment.ts) through
Forge `invokeRemote` with the user's token.

1. It checks the Forge token and the issue context, then loads the issue as the
   current user. If the description is under 50 characters it returns
   `insufficient_context`.
2. It embeds the summary and description and searches pgvector
   ([risk-search.ts](../src/risk-search.ts)):
   - only completed bugs with a historical impact;
   - similarity S ≥ 0.525, up to 20 bugs;
   - each bug's S is its best-matching chunk.
3. It drops bugs the user can't see (a JQL `key in (...)` check made as that
   user) and keeps at most 15. If none are left it returns `insufficient_data`
   without calling the LLM.
4. `gpt-5-mini` groups every bug into clusters by root cause and writes up to 5
   risk areas ([risk-generation.ts](../src/risk-generation.ts)). It can't drop
   a bug: any it skips go into one "unclassified" cluster, which adds at most 1
   to m.
5. The backend computes the scores
   ([risk-calculations.ts](../src/risk-calculations.ts)).

### Formulas

| Value | Formula |
|---|---|
| Historical impact | Hᵢ = 0.6·Pᵢ + 0.4·Fᵢ |
| Fix effort | Fᵢ = min(1, ln(1 + hours) / ln(1 + 40)) |
| Priority Pᵢ | Highest/Critical 1.0, High 0.8, Medium 0.5, Low 0.25, Lowest 0.1 |
| Risk | (Σ Sᵢ·Hᵢ / Σ Sᵢ) · (1 − e^(−m/2)), where m is the number of clusters |
| Confidence | average(Sᵢ) · (1 − e^(−m/2)) · average(Qᵢ) |
| Data quality Qᵢ | share of {description, priority, time spent} that is filled in |
| Level | High from 0.65, Medium from 0.40, otherwise Low |

## Live state

| Check | Result |
|---|---|
| Deployed config | Matches the code: threshold 0.525, limit 15, query text `summary-description`, model `gpt-5-mini`. Stack last updated 2026-10-03. |
| Index | 36 bugs, all indexed and up to date, 0 failures, queue empty. |
| Usable evidence | 34 Done bugs. 2 In Progress bugs (SCRUM-17, SCRUM-76) are excluded. |
| Event pipeline | Hourly token refresh still arriving. 3 issue-created events after 2026-10-05 (last on 2026-11-01) weren't bugs, so nothing new was indexed. Last sync 2026-10-05. |
| Assessment runs | 28 since the 2026-10-03 deploy, the last on 2026-10-05. 21 completed, 7 `insufficient_data`, no errors or timeouts. Slowest 15.3 s. |
| Reproducibility | The three SCRUM-22 runs all gave m = 10 and Risk 66.2%. |
| Tests | 27/27 unit tests pass (`npm test`). |

The formula reproduces the logged scores: SCRUM-59 ≈ 32%, and SCRUM-22's 66.2%
is under its 68.1% upper bound.

## Findings

### 1. The risk level depends mostly on m, not on severity

The second part of the Risk formula caps the score:

| m | Highest possible Risk (H = 1) | Typical High-priority, 8 h bug (H = 0.717) |
|---|---|---|
| 1 | 39.3% (always Low) | 28.2% Low |
| 2 | 63.2% (never High) | 45.3% Medium |
| 3 | 77.7% | 55.7% Medium |
| 4 | 86.5% | 62.0% Medium |
| 5 | 91.8% | 65.8% High |
| 10 | 99.3% | 71.2% High |

A single defect pattern can never rate above Low, even a Highest-priority bug
with a perfect match. SCRUM-59 (duplicate Stripe charge, Highest priority)
scored 32%, Low. And m comes from the LLM.

The constants τ = 2 and the 0.65 / 0.40 level thresholds were set by judgement.
Story 3 tuned only the search settings.

### 2. The code computes one overall score; the methodology defines one per risk area

In [Risk_Assistant_Methodology.pdf](add-calculations/Risk_Assistant_Methodology.pdf),
Riskₐ uses the m of one risk area. The code counts clusters across all evidence.
[ui-risk-assessment-spec.md](ui-risk-assessment-spec.md) §10.3 chose this on
purpose.

The effect: five unrelated one-bug areas score the same as five independent
bugs in one area. That undercuts the methodology's argument that repeated
independent problems in one area are a stronger signal. The dissertation text
and the code should be brought into line.

### 3. Scores repeat, but the explanations don't

Across the three identical SCRUM-22 runs, 5, 5 and then 0 of the 10 clusters
were left out of every risk area (`unattachedClusterCount` in the logs). The
numbers are reproducible; the risk areas shown to the user are not.

### 4. How close a bug matches doesn't change the size of Risk

Similarity only weights bugs against each other, so the 0.525 cut-off is the
only filter ([story3-search-relevance.md](add-calculations/story3-search-relevance.md) §5).

- Only 0.525 passed the acceptance criteria; 0.50 and 0.55 both failed.
- The cut-off was tuned and scored on the same 21 queries, labelled by the same
  person who wrote the test data. There is no held-out set, so the reported
  precision 0.81 and recall 0.84 are optimistic.

### 5. Data quality Q does nothing in practice

- A bug without a recognised priority gets no impact score, and the search
  excludes it (`historical_impact IS NOT NULL`,
  [risk-search.ts:125](../src/risk-search.ts)). So the priority part of Q is
  always 1.
- In the live data, every evidence bug has a description and logged time, so
  Q = 1 everywhere and Confidence = average S × multiplier.
- Missing time spent counts as 0 hours
  ([risk-calculations.ts:49](../src/risk-calculations.ts)). An unknown fix
  effort therefore lowers Risk as if the fix were trivial, when it should only
  lower Confidence.

### 6. "Completed" is decided by the status's display name

`COMPLETED_BUG_STATUSES = ['in qa', 'done', '已完成']`
([risk-calculations.ts:24](../src/risk-calculations.ts)). The live index only
has Chinese status names (`已完成`, `正在进行`), from the system user's language
setting. Renaming a status or changing that language silently removes every bug
from the evidence.

- **Root cause:** Jira already records whether a bug is fixed, as the status
  category (`statusCategory.key = 'done'`) and the resolution. The code guesses
  it from display names instead.
- **Fix:** store the status category (and resolution) when indexing and filter
  on it. Keep "In QA" as an explicit, configurable addition if it should count.
  Existing bugs need a one-off re-sync, because they are only re-read when a
  Jira event arrives.
- **Runner-up rejected:** adding more translated names would break again on the
  next workflow or language change.

Priority is also mapped by name (`PRIORITY_SCORES`). It works today because the
names are English, but a custom or translated priority scheme would drop bugs
from the evidence the same way.

## Other notes

- The Postgres database accepts connections from any IP on port 5432
  ([risk-assistant-stack.ts](../lib/risk-assistant-stack.ts)). The code labels
  this as an MVP choice.
- Live Jira was not queried directly: there is no Jira API token or CLI on the
  development machine. The app's own copy of the bugs in RDS plus the Forge
  event logs were used instead.

## Open decisions

Findings 1, 2 and 5 are choices about the method itself:

- Calibrate τ and the level thresholds on a labelled set, the same way story 3
  did for the search settings.
- Decide between one overall score and one score per risk area, and update
  either the methodology or the code.
- Decide how missing time spent should affect Risk and Confidence.
