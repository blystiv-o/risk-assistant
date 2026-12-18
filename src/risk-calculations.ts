import type {
  RiskCalculationDebug,
  RiskCandidate,
  RiskConfidence,
  RiskLevel,
} from './risk-types';

const PRIORITY_SCORES: Readonly<Record<string, number>> = {
  highest: 1,
  critical: 1,
  high: 0.8,
  medium: 0.5,
  low: 0.25,
  lowest: 0.1,
};

const PRIORITY_WEIGHT = 0.6;
const EFFORT_WEIGHT = 0.4;
const MAX_EFFORT_HOURS = 40;
// τ in 1 − e^(−m/τ): how many independent patterns it takes for the multiplier
// to saturate. Risk and Confidence each have their own, tunable from the UI.
export const MIN_SATURATION = 1;
export const MAX_SATURATION = 10;

export type SaturationParameters = {
  risk: number;
  confidence: number;
};

export const DEFAULT_SATURATION: Readonly<SaturationParameters> = {
  risk: 2,
  confidence: 2,
};

// Manual values for the Confidence factors, for experiments from the UI. Each
// one replaces the value derived from the evidence; Risk is not affected.
export type ConfidenceOverrides = {
  averageSimilarity?: number;
  patternCount?: number;
  averageDataQuality?: number;
};

export const MAX_PATTERN_COUNT_OVERRIDE = 100;

export type ScoreParameters = {
  saturation: SaturationParameters;
  confidenceOverrides: ConfidenceOverrides;
};

export const DEFAULT_SCORE_PARAMETERS: Readonly<ScoreParameters> = {
  saturation: DEFAULT_SATURATION,
  confidenceOverrides: {},
};

export function isValidSaturation(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_SATURATION &&
    value <= MAX_SATURATION
  );
}

// Jira returns localized status names for this installation. `已完成` is Done.
export const COMPLETED_BUG_STATUSES = ['in qa', 'done', '已完成'] as const;

export type RiskScores = {
  riskScore: number;
  riskLevel: RiskLevel;
  confidenceScore: number;
  confidenceLevel: RiskConfidence;
  calculationDebug: RiskCalculationDebug;
};

export function isCompletedBugStatus(status: string): boolean {
  return COMPLETED_BUG_STATUSES.includes(
    status.trim().toLowerCase() as (typeof COMPLETED_BUG_STATUSES)[number],
  );
}

export function calculateHistoricalImpact(
  priority: string | null,
  timeSpentSeconds: number | null,
): number | null {
  const priorityScore = normalizedPriority(priority);
  if (priorityScore === null) {
    return null;
  }

  const hours = Math.max(0, (timeSpentSeconds ?? 0) / 3_600);
  const effort = Math.min(
    1,
    Math.log1p(hours) / Math.log1p(MAX_EFFORT_HOURS),
  );
  return clamp(PRIORITY_WEIGHT * priorityScore + EFFORT_WEIGHT * effort);
}

export function calculateDataQuality(input: {
  hasDescription: boolean;
  priority: string | null;
  timeSpentSeconds: number | null;
}): number {
  const available = [
    input.hasDescription,
    normalizedPriority(input.priority) !== null,
    input.timeSpentSeconds !== null,
  ].filter(Boolean).length;
  return available / 3;
}

export function calculateRiskScores(
  candidates: RiskCandidate[],
  independentClusterCount: number,
  { saturation, confidenceOverrides }: ScoreParameters = DEFAULT_SCORE_PARAMETERS,
): RiskScores {
  if (candidates.length === 0 || independentClusterCount < 1) {
    throw new Error('Risk calculation requires evidence and at least one cluster');
  }

  const similarityTotal = candidates.reduce(
    (total, candidate) => total + candidate.similarity,
    0,
  );
  if (similarityTotal <= 0) {
    throw new Error('Risk calculation requires positive similarity');
  }

  const weightedImpact =
    candidates.reduce(
      (total, candidate) =>
        total + candidate.similarity * candidate.historicalImpact,
      0,
    ) / similarityTotal;
  const averageSimilarity = similarityTotal / candidates.length;
  const averageDataQuality =
    candidates.reduce((total, candidate) => total + candidate.dataQuality, 0) /
    candidates.length;
  const riskMultiplier = saturationMultiplier(
    independentClusterCount,
    saturation.risk,
  );
  const confidenceInputs = {
    averageSimilarity: confidenceOverrides.averageSimilarity ?? averageSimilarity,
    patternCount: confidenceOverrides.patternCount ?? independentClusterCount,
    averageDataQuality:
      confidenceOverrides.averageDataQuality ?? averageDataQuality,
  };
  const confidenceMultiplier = saturationMultiplier(
    confidenceInputs.patternCount,
    saturation.confidence,
  );
  const riskScore = clamp(weightedImpact * riskMultiplier);
  const confidenceScore = clamp(
    confidenceInputs.averageSimilarity *
      confidenceMultiplier *
      confidenceInputs.averageDataQuality,
  );
  const roundedRiskScore = roundScore(riskScore);
  const roundedConfidenceScore = roundScore(confidenceScore);

  return {
    riskScore: roundedRiskScore,
    riskLevel: levelForScore(roundedRiskScore),
    confidenceScore: roundedConfidenceScore,
    confidenceLevel: levelForScore(roundedConfidenceScore),
    calculationDebug: {
      evidenceCount: candidates.length,
      similaritySum: similarityTotal,
      weightedImpactSum: weightedImpact * similarityTotal,
      weightedHistoricalImpact: weightedImpact,
      averageSimilarity,
      averageDataQuality,
      clusterMultiplier: riskMultiplier,
      riskSaturation: saturation.risk,
      confidenceMultiplier,
      confidenceSaturation: saturation.confidence,
      confidenceInputs,
      unroundedRiskScore: riskScore,
      unroundedConfidenceScore: confidenceScore,
      evidence: candidates.map((candidate) => {
        const priorityScore = normalizedPriority(candidate.priority) ?? 0;
        const hours = Math.max(0, (candidate.timeSpentSeconds ?? 0) / 3_600);
        const effortScore = Math.min(
          1,
          Math.log1p(hours) / Math.log1p(MAX_EFFORT_HOURS),
        );
        return {
          key: candidate.key,
          similarity: candidate.similarity,
          historicalImpact: candidate.historicalImpact,
          weightedImpact: candidate.similarity * candidate.historicalImpact,
          dataQuality: candidate.dataQuality,
          hasDescription: candidate.hasDescription,
          priority: candidate.priority,
          priorityScore,
          timeSpentSeconds: candidate.timeSpentSeconds,
          effortScore,
        };
      }),
    },
  };
}

export function levelForScore(score: number): RiskLevel {
  if (score >= 0.65) {
    return 'high';
  }
  if (score >= 0.4) {
    return 'medium';
  }
  return 'low';
}

function normalizedPriority(priority: string | null): number | null {
  if (!priority) {
    return null;
  }
  return PRIORITY_SCORES[priority.trim().toLowerCase()] ?? null;
}

function saturationMultiplier(count: number, saturation: number): number {
  return 1 - Math.exp(-count / saturation);
}

function roundScore(score: number): number {
  return Math.round(score * 1_000) / 1_000;
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}
