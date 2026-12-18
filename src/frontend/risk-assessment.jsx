import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  Heading,
  Inline,
  Link,
  Lozenge,
  Spinner,
  Stack,
  Strong,
  Text,
  Textfield,
  useProductContext,
  xcss,
} from '@forge/react';
import { invokeRemote } from '@forge/bridge';

const riskBoxStyles = xcss({
  border: '1px solid color.border',
  borderRadius: 'border.radius.200',
  padding: 'space.200',
});

const calculationBoxStyles = xcss({
  border: '1px solid color.border',
  borderRadius: 'border.radius.200',
  padding: 'space.200',
  backgroundColor: 'color.background.neutral.subtle',
});

const LEVEL_APPEARANCE = {
  high: 'removed',
  medium: 'moved',
  low: 'success',
};

function App() {
  const context = useProductContext();
  const issueId = context?.extension?.issue?.id;
  const issueKey = context?.extension?.issue?.key;
  const isNewToIssue = context?.extension?.isNewToIssue;
  const [state, setState] = useState({ kind: 'loading' });
  const [saturationInput, setSaturationInput] = useState('2');
  const [confidenceSaturationInput, setConfidenceSaturationInput] = useState('2');
  const saturation = parseInRange(saturationInput, 1, 10);
  const confidenceSaturation = parseInRange(confidenceSaturationInput, 1, 10);
  // Empty override = use the value derived from the evidence.
  const [similarityInput, setSimilarityInput] = useState('');
  const [patternInput, setPatternInput] = useState('');
  const [qualityInput, setQualityInput] = useState('');
  const overrides = {
    averageSimilarity: parseOptional(similarityInput, 0, 1),
    patternCount: parseOptional(patternInput, 0, 100, true),
    averageDataQuality: parseOptional(qualityInput, 0, 1),
  };
  const inFlight = useRef(false);
  const parametersRef = useRef();
  parametersRef.current = { saturation, confidenceSaturation, overrides };

  const assess = useCallback(async () => {
    const parameters = parametersRef.current;
    const overrideValues = Object.values(parameters.overrides);
    if (!issueId || !issueKey || parameters.saturation === null ||
        parameters.confidenceSaturation === null ||
        overrideValues.some((value) => value === null) || inFlight.current) {
      return;
    }
    // JSON drops undefined, so an empty override is simply not sent.
    inFlight.current = true;
    setState({ kind: 'loading' });
    try {
      const response = await invokeRemote({
        path: '/v1/risks/evaluate',
        method: 'POST',
        body: {
          issueId,
          issueKey,
          saturation: parameters.saturation,
          confidenceSaturation: parameters.confidenceSaturation,
          confidenceOverrides: parameters.overrides,
        },
      });
      if (response.status !== 200 || !isAssessment(response.body)) {
        console.error('Risk assessment request failed', {
          status: response.status,
          requestId: response.body?.requestId,
        });
        setState({ kind: 'error' });
        return;
      }
      setState({ kind: 'result', assessment: response.body });
    } catch (error) {
      console.error('Risk assessment request failed', {
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      setState({ kind: 'error' });
    } finally {
      inFlight.current = false;
    }
  }, [issueId, issueKey]);

  useEffect(() => {
    if (issueId && issueKey && isNewToIssue === true) {
      void assess();
    } else if (issueId && issueKey && isNewToIssue === false) {
      setState({ kind: 'idle' });
    }
  }, [assess, isNewToIssue, issueId, issueKey]);

  let content;
  if (!issueId || !issueKey) {
    content = <ErrorState onRetry={assess} />;
  } else if (state.kind === 'idle') {
    content = <IdleState onAssess={assess} />;
  } else if (state.kind === 'loading') {
    content = <LoadingState />;
  } else if (state.kind === 'error') {
    content = <ErrorState onRetry={assess} />;
  } else {
    content = <Assessment assessment={state.assessment} onRefresh={assess} />;
  }
  return (
    <Stack space="space.200">
      <Heading as="h2" size="medium">Risk assessment</Heading>
      <NumberField
        label="Risk saturation τ (1–10)"
        value={saturationInput}
        onChange={setSaturationInput}
        min={1}
        max={10}
      />
      <NumberField
        label="Confidence saturation τc (1–10)"
        value={confidenceSaturationInput}
        onChange={setConfidenceSaturationInput}
        min={1}
        max={10}
      />
      <Text color="color.text.subtle">
        Confidence overrides (optional, for experiments). Leave empty to use the values from the evidence; applied on the next assessment.
      </Text>
      <NumberField label="Average similarity S̄ (0–1)" value={similarityInput} onChange={setSimilarityInput} min={0} max={1} optional />
      <NumberField label="Independent patterns m (0–100)" value={patternInput} onChange={setPatternInput} min={0} max={100} step={1} optional />
      <NumberField label="Average data quality Q (0–1)" value={qualityInput} onChange={setQualityInput} min={0} max={1} optional />
      {content}
    </Stack>
  );
}

function NumberField({ label, value, onChange, min, max, step = 'any', optional = false }) {
  const valid = optional
    ? parseOptional(value, min, max, step === 1) !== null
    : parseInRange(value, min, max, step === 1) !== null;
  return (
    <Stack space="space.050">
      <Text>{label}</Text>
      <Textfield
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        isInvalid={!valid}
        onChange={(event) => onChange(event.target.value)}
      />
      {valid ? null : (
        <Text color="color.text.danger">
          Enter {step === 1 ? 'a whole number' : 'a number'} from {min} to {max}.
        </Text>
      )}
    </Stack>
  );
}

function IdleState({ onAssess }) {
  return (
    <Box paddingBlock="space.300">
      <Stack space="space.150">
        <Text>Run an assessment to check this issue against similar historical bugs.</Text>
        <Inline>
          <Button appearance="primary" onClick={onAssess}>Assess risks</Button>
        </Inline>
      </Stack>
    </Box>
  );
}

function LoadingState() {
  return (
    <Box paddingBlock="space.300" role="status">
      <Inline space="space.150" alignBlock="center">
        <Spinner size="medium" label="Assessing risks" />
        <Stack space="space.050">
          <Text>Analyzing the issue and similar historical bugs…</Text>
          <Text color="color.text.subtle">This may take up to 25 seconds.</Text>
        </Stack>
      </Inline>
    </Box>
  );
}

function ErrorState({ onRetry }) {
  return (
    <Box paddingBlock="space.300" role="alert">
      <Stack space="space.150">
        <Heading as="h3" size="small">We couldn't assess the risks.</Heading>
        <Text>Try again. If the problem persists, contact your Jira admin.</Text>
        <Inline>
          <Button appearance="primary" onClick={onRetry}>Try again</Button>
        </Inline>
      </Stack>
    </Box>
  );
}

function Assessment({ assessment, onRefresh }) {
  if (assessment.status === 'insufficient_context') {
    return (
      <ResultShell onRefresh={onRefresh}>
        <EmptyState
          title="Add more details to assess risks"
          description="Add a description of at least 50 characters, then refresh the assessment."
        />
      </ResultShell>
    );
  }
  if (assessment.status === 'insufficient_data') {
    return (
      <ResultShell onRefresh={onRefresh}>
        <EmptyState
          title="Not enough data to assess risks"
          description="We could not find enough similar historical bugs. This does not mean there are no risks."
        />
      </ResultShell>
    );
  }
  if (assessment.risks.length === 0 && !assessment.calculationDebug) {
    return (
      <ResultShell onRefresh={onRefresh}>
        <EmptyState
          title="No potential risks found"
          description="Automated assessment does not guarantee that no risks exist."
        />
      </ResultShell>
    );
  }
  const riskCount = assessment.risks.length;
  return (
    <ResultShell
      onRefresh={onRefresh}
      summary={`${riskCount === 0 ? 'No' : riskCount} ${riskCount === 1 ? 'risk area' : 'risk areas'} found · ${relativeTime(assessment.assessedAt)}`}
    >
      <Stack space="space.200">
        <AssessmentScores assessment={assessment} />
        <CalculationDebug assessment={assessment} />
        {assessment.risks.map((risk) => <RiskArea key={risk.id} risk={risk} />)}
        {assessment.otherRelatedIssues.length > 0 && (
          <OtherEvidence issues={assessment.otherRelatedIssues} />
        )}
      </Stack>
    </ResultShell>
  );
}

function AssessmentScores({ assessment }) {
  return (
    <Stack space="space.050">
      <Inline space="space.100" alignBlock="center" shouldWrap>
        <Lozenge appearance={LEVEL_APPEARANCE[assessment.riskLevel]} isBold>
          {assessment.riskLevel.toUpperCase()} RISK
        </Lozenge>
        <Text color="color.text.subtle">
          Risk: {formatPercent(assessment.riskScore)} · Confidence: {formatPercent(assessment.confidenceScore)} — {capitalize(assessment.confidence)}
        </Text>
      </Inline>
      <Text color="color.text.subtle">
        {assessment.independentDefectClusterCount} independent historical {assessment.independentDefectClusterCount === 1 ? 'defect pattern' : 'defect patterns'}
      </Text>
    </Stack>
  );
}

function CalculationDebug({ assessment }) {
  const debug = assessment.calculationDebug;
  if (!debug) return null;
  const clusterCount = assessment.independentDefectClusterCount;
  const inputs = debug.confidenceInputs;
  return (
    <Box xcss={calculationBoxStyles}>
      <Stack space="space.200">
        <Stack space="space.050">
          <Heading as="h3" size="small">Calculation details · debug</Heading>
          <Text color="color.text.subtle">
            Risk measures historical impact. Confidence measures how strong and complete the historical evidence is. Scores are rounded only after the full calculation.
          </Text>
        </Stack>

        <Section title="1. Evidence used in the calculation">
          <Stack space="space.150">
            {debug.evidence.map((item) => {
              const availableFields = Number(item.hasDescription) +
                Number(item.priorityScore > 0) + Number(item.timeSpentSeconds !== null);
              const effortLabel = item.timeSpentSeconds === null
                ? 'not set → 0 h'
                : formatHours(item.timeSpentSeconds);
              return (
                <Stack key={`${item.key}-calculation`} space="space.050">
                  <Text>
                    <Strong>{item.key}</Strong>: S = {formatPercent(item.similarity)}, H = {formatPercent(item.historicalImpact)}, S × H = {formatPercent(item.weightedImpact)}
                  </Text>
                  <Text color="color.text.subtle">
                    Historical Impact: H = 0.6 × P + 0.4 × E = 0.6 × {formatPercent(item.priorityScore)} ({item.priority ?? 'no priority'}) + 0.4 × {formatPercent(item.effortScore)} ({effortLabel}) = {formatPercent(item.historicalImpact)}.
                  </Text>
                  <Text color="color.text.subtle">
                    Effort: E = min(1, ln(1 + hours) / ln(41)). Data Quality: Q = {availableFields}/3 = {formatPercent(item.dataQuality)} ({fieldState('Description', item.hasDescription)}, {fieldState('Priority', item.priorityScore > 0)}, {fieldState('Time tracking', item.timeSpentSeconds !== null)}).
                  </Text>
                </Stack>
              );
            })}
            {assessment.unclassifiedIssueKeys.length > 0 && (
              <Text color="color.text.subtle">
                Not classified by the model (counted as one pattern): {assessment.unclassifiedIssueKeys.join(', ')}.
              </Text>
            )}
          </Stack>
        </Section>

        <Section title="2. Overall Risk">
          <Stack space="space.050">
            <Text>Risk = (Σ(Sᵢ × Hᵢ) / ΣSᵢ) × (1 − e^(−m/τ)), τ = {formatNumber(debug.riskSaturation)}</Text>
            <Text color="color.text.subtle">
              Similarity-weighted impact = {formatNumber(debug.weightedImpactSum)} / {formatNumber(debug.similaritySum)} = {formatPercent(debug.weightedHistoricalImpact)}.
            </Text>
            <Text color="color.text.subtle">
              Cluster multiplier = 1 − e^(−{clusterCount}/{formatNumber(debug.riskSaturation)}) = {formatPercent(debug.clusterMultiplier)}. Here m = {clusterCount} independent {clusterCount === 1 ? 'pattern' : 'patterns'}; more independent evidence increases the multiplier, with diminishing returns.
            </Text>
            <Text>
              Risk = {formatPercent(debug.weightedHistoricalImpact)} × {formatPercent(debug.clusterMultiplier)} = {formatPercent(debug.unroundedRiskScore)} → <Strong>{formatPercent(assessment.riskScore)} ({capitalize(assessment.riskLevel)})</Strong>.
            </Text>
          </Stack>
        </Section>

        <Section title="3. Overall Confidence">
          <Stack space="space.050">
            <Text>Confidence = average(Sᵢ) × (1 − e^(−m/τc)) × average(Qᵢ), τc = {formatNumber(debug.confidenceSaturation)}</Text>
            <Text color="color.text.subtle">
              Average similarity = {formatPercent(debug.similaritySum)} / {debug.evidenceCount} = {formatPercent(debug.averageSimilarity)}. Average Data Quality = {formatPercent(debug.averageDataQuality)}.
            </Text>
            {overriddenFactors(debug, clusterCount).length > 0 && (
              <Text color="color.text.warning">
                Manual override: {overriddenFactors(debug, clusterCount).join(', ')}.
              </Text>
            )}
            <Text color="color.text.subtle">
              Cluster multiplier = 1 − e^(−{inputs.patternCount}/{formatNumber(debug.confidenceSaturation)}) = {formatPercent(debug.confidenceMultiplier)}.
            </Text>
            <Text>
              Confidence = {formatPercent(inputs.averageSimilarity)} × {formatPercent(debug.confidenceMultiplier)} × {formatPercent(inputs.averageDataQuality)} = {formatPercent(debug.unroundedConfidenceScore)} → <Strong>{formatPercent(assessment.confidenceScore)} ({capitalize(assessment.confidence)})</Strong>.
            </Text>
            <Text color="color.text.subtle">
              Level thresholds: Low &lt; 40%; Medium 40–64.9%; High ≥ 65%.
            </Text>
          </Stack>
        </Section>
      </Stack>
    </Box>
  );
}

function overriddenFactors(debug, clusterCount) {
  const inputs = debug.confidenceInputs;
  return [
    inputs.averageSimilarity !== debug.averageSimilarity && `S̄ = ${formatPercent(inputs.averageSimilarity)}`,
    inputs.patternCount !== clusterCount && `m = ${inputs.patternCount}`,
    inputs.averageDataQuality !== debug.averageDataQuality && `Q = ${formatPercent(inputs.averageDataQuality)}`,
  ].filter(Boolean);
}

function ResultShell({ children, onRefresh, summary }) {
  return (
    <Stack space="space.200" role="status">
      <Inline alignBlock="center" spread="space-between">
        {summary ? <Text color="color.text.subtle">{summary}</Text> : <Text> </Text>}
        <Button appearance="subtle" onClick={onRefresh}>Refresh assessment</Button>
      </Inline>
      {children}
    </Stack>
  );
}

function EmptyState({ title, description }) {
  return (
    <Box paddingBlock="space.200">
      <Stack space="space.100">
        <Heading as="h3" size="small">{title}</Heading>
        <Text>{description}</Text>
      </Stack>
    </Box>
  );
}

function RiskArea({ risk }) {
  return (
    <Box xcss={riskBoxStyles}>
      <Stack space="space.150">
        <EvidenceMetrics issues={risk.relatedIssues} />
        <Heading as="h3" size="small">{risk.title}</Heading>
        <Text>{risk.summary}</Text>
        <Section title="Why this is relevant">
          <Text>{risk.relevance}</Text>
        </Section>
        <Section title="Related bugs">
          <RelatedIssues issues={risk.relatedIssues} />
        </Section>
        {risk.recommendations?.length > 0 && (
          <Section title="What to investigate">
            <Stack space="space.050">
              {risk.recommendations.map((item, index) => (
                <Text key={`${risk.id}-recommendation-${index}`}>• {item}</Text>
              ))}
            </Stack>
          </Section>
        )}
        {risk.regressionScenarios?.length > 0 && (
          <Section title="Regression scenarios">
            <Stack space="space.050">
              {risk.regressionScenarios.map((item, index) => (
                <Text key={`${risk.id}-scenario-${index}`}>• {item}</Text>
              ))}
            </Stack>
          </Section>
        )}
      </Stack>
    </Box>
  );
}

function OtherEvidence({ issues }) {
  return (
    <Box xcss={riskBoxStyles}>
      <Stack space="space.150">
        <Heading as="h3" size="small">Other historical evidence</Heading>
        <Text color="color.text.subtle">
          These bugs are counted in Risk and Confidence but are not part of a separate risk area.
        </Text>
        <Stack space="space.075">
          {issues.map((issue) => (
            <Text key={`${issue.key}-other`}>
              <Link href={issue.url}>{issue.key}</Link> — {issue.summary} · S = {formatPercent(issue.similarity)} · H = {formatPercent(issue.historicalImpact)}
            </Text>
          ))}
        </Stack>
      </Stack>
    </Box>
  );
}

function EvidenceMetrics({ issues }) {
  return (
    <Stack space="space.050">
      <Text color="color.text.subtle">Historical evidence · debug</Text>
      {issues.map((issue) => (
        <Text key={`${issue.key}-metrics`} color="color.text.subtle">
          <Link href={issue.url}>{issue.key}</Link> · Search similarity: {formatPercent(issue.similarity)} · Historical impact: {formatPercent(issue.historicalImpact)}
        </Text>
      ))}
    </Stack>
  );
}

function Section({ title, children }) {
  return (
    <Stack space="space.050">
      <Heading as="h4" size="xsmall">{title}</Heading>
      {children}
    </Stack>
  );
}

function RelatedIssues({ issues }) {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? issues : issues.slice(0, 5);
  const hiddenCount = issues.length - visible.length;
  return (
    <Stack space="space.075">
      {visible.map((issue) => (
        <Text key={issue.key}>
          <Link href={issue.url}>{issue.key}</Link> — {issue.summary}
        </Text>
      ))}
      {hiddenCount > 0 && (
        <Inline>
          <Button appearance="link" onClick={() => setExpanded(true)}>
            Show {hiddenCount} more
          </Button>
        </Inline>
      )}
    </Stack>
  );
}

function isAssessment(value) {
  if (!isRecord(value) || typeof value.requestId !== 'string' ||
      !['completed', 'insufficient_context', 'insufficient_data'].includes(value.status) ||
      typeof value.assessedAt !== 'string' || Number.isNaN(Date.parse(value.assessedAt)) ||
      !Array.isArray(value.risks)) {
    return false;
  }
  if (value.status !== 'completed') {
    return value.risks.length === 0;
  }
  if (!['low', 'medium', 'high'].includes(value.riskLevel) ||
      !isScore(value.riskScore) ||
      !['low', 'medium', 'high'].includes(value.confidence) ||
      !isScore(value.confidenceScore) ||
      !Number.isInteger(value.independentDefectClusterCount) ||
      value.independentDefectClusterCount < 0 ||
      !isCalculationDebug(value.calculationDebug) ||
      !Array.isArray(value.unclassifiedIssueKeys) ||
      !value.unclassifiedIssueKeys.every((key) => typeof key === 'string') ||
      !Array.isArray(value.otherRelatedIssues) ||
      !value.otherRelatedIssues.every(isRelatedIssue)) {
    return false;
  }
  return value.risks.every((risk) =>
    isRecord(risk) && typeof risk.id === 'string' && typeof risk.title === 'string' &&
    typeof risk.summary === 'string' && typeof risk.relevance === 'string' &&
    Array.isArray(risk.relatedIssues) && risk.relatedIssues.every(isRelatedIssue) &&
    optionalStringArray(risk.recommendations) && optionalStringArray(risk.regressionScenarios));
}

function isRelatedIssue(issue) {
  return isRecord(issue) && typeof issue.key === 'string' &&
    typeof issue.summary === 'string' && typeof issue.url === 'string' &&
    isScore(issue.similarity) && isScore(issue.historicalImpact);
}

function isCalculationDebug(value) {
  if (value === null) return true;
  if (!isRecord(value) || !Number.isInteger(value.evidenceCount) ||
      value.evidenceCount < 1 || !Array.isArray(value.evidence) ||
      value.evidence.length !== value.evidenceCount) {
    return false;
  }
  const scores = [
    value.similaritySum,
    value.weightedImpactSum,
    value.weightedHistoricalImpact,
    value.averageSimilarity,
    value.averageDataQuality,
    value.clusterMultiplier,
    value.confidenceMultiplier,
    value.unroundedRiskScore,
    value.unroundedConfidenceScore,
  ];
  if (!scores.every(isNonNegativeNumber) ||
      !isNonNegativeNumber(value.riskSaturation) ||
      !isNonNegativeNumber(value.confidenceSaturation) ||
      !isRecord(value.confidenceInputs) ||
      !isScore(value.confidenceInputs.averageSimilarity) ||
      !Number.isInteger(value.confidenceInputs.patternCount) ||
      !isScore(value.confidenceInputs.averageDataQuality)) return false;
  return value.evidence.every((item) =>
    isRecord(item) && typeof item.key === 'string' &&
    typeof item.hasDescription === 'boolean' &&
    (typeof item.priority === 'string' || item.priority === null) &&
    (isNonNegativeNumber(item.timeSpentSeconds) || item.timeSpentSeconds === null) &&
    [item.similarity, item.historicalImpact, item.weightedImpact, item.dataQuality,
      item.priorityScore, item.effortScore].every(isScore));
}

function optionalStringArray(value) {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function relativeTime(value) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes === 1) return '1 min ago';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
}

// undefined = left empty, null = invalid.
function parseOptional(input, min, max, integer = false) {
  if (input.trim() === '') return undefined;
  return parseInRange(input, min, max, integer);
}

function parseInRange(input, min, max, integer = false) {
  if (input.trim() === '') return null;
  const value = Number(input);
  if (!Number.isFinite(value) || value < min || value > max) return null;
  if (integer && !Number.isInteger(value)) return null;
  return value;
}

function capitalize(value) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function isScore(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function fieldState(label, present) {
  return `${label}: ${present ? 'available' : 'missing'}`;
}

function formatHours(seconds) {
  const hours = seconds / 3_600;
  return `${Math.round(hours * 10) / 10} h`;
}

function formatNumber(value) {
  return String(Math.round(value * 1_000) / 1_000);
}

function formatPercent(value) {
  const percentage = Math.round(value * 1_000) / 10;
  return `${percentage}%`;
}

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
