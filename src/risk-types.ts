export type RiskLevel = 'low' | 'medium' | 'high';
export type RiskConfidence = 'low' | 'medium' | 'high';

export type RelatedIssue = {
  key: string;
  summary: string;
  url: string;
  similarity: number;
  historicalImpact: number;
};

export type RiskEvidenceCalculation = {
  key: string;
  similarity: number;
  historicalImpact: number;
  weightedImpact: number;
  dataQuality: number;
  hasDescription: boolean;
  priority: string | null;
  priorityScore: number;
  timeSpentSeconds: number | null;
  effortScore: number;
};

export type RiskCalculationDebug = {
  evidenceCount: number;
  similaritySum: number;
  weightedImpactSum: number;
  weightedHistoricalImpact: number;
  averageSimilarity: number;
  averageDataQuality: number;
  clusterMultiplier: number;
  riskSaturation: number;
  confidenceMultiplier: number;
  confidenceSaturation: number;
  // The S̄, m and Q actually used for Confidence: derived, or overridden.
  confidenceInputs: {
    averageSimilarity: number;
    patternCount: number;
    averageDataQuality: number;
  };
  unroundedRiskScore: number;
  unroundedConfidenceScore: number;
  evidence: RiskEvidenceCalculation[];
};

export type RiskArea = {
  id: string;
  title: string;
  summary: string;
  relevance: string;
  relatedIssues: RelatedIssue[];
  recommendations?: string[];
  regressionScenarios?: string[];
};

export type RiskAssessmentResult = {
  riskScore: number;
  riskLevel: RiskLevel;
  confidenceScore: number;
  confidence: RiskConfidence;
  independentDefectClusterCount: number;
  calculationDebug: RiskCalculationDebug;
  unclassifiedIssueKeys: string[];
  otherRelatedIssues: RelatedIssue[];
  risks: RiskArea[];
};

export type RiskClassificationStats = {
  evidenceCount: number;
  clusterCount: number;
  unclassifiedCount: number;
  duplicateAssignmentCount: number;
  unattachedClusterCount: number;
};

export type GeneratedRiskAssessment = {
  assessment: RiskAssessmentResult;
  stats: RiskClassificationStats;
};

type RiskAssessmentBase = {
  requestId: string;
  assessedAt: string;
};

export type RiskAssessmentResponse =
  | (RiskAssessmentBase & RiskAssessmentResult & { status: 'completed' })
  | (RiskAssessmentBase & {
      status: 'insufficient_context' | 'insufficient_data';
      risks: [];
    });

export type CurrentIssue = {
  id: string;
  key: string;
  summary: string;
  description: string;
  projectKey: string;
  issueType: string;
  priority: string | null;
  status: string;
  components: string[];
  labels: string[];
  affectedVersions: string[];
};

export type RiskCandidate = {
  jiraId: string;
  key: string;
  projectKey: string;
  summary: string;
  priority: string | null;
  status: string;
  components: string[];
  labels: string[];
  affectedVersions: string[];
  similarity: number;
  relevantText: string;
  historicalImpact: number;
  dataQuality: number;
  hasDescription: boolean;
  timeSpentSeconds: number | null;
};

export type GeneratedDefectCluster = {
  id: string;
  pattern: string;
  relatedIssueKeys: string[];
};

export type GeneratedRisk = {
  id: string;
  title: string;
  summary: string;
  relevance: string;
  clusterIds: string[];
  recommendations?: string[];
  regressionScenarios?: string[];
};

export type GeneratedAssessment = {
  defectClusters: GeneratedDefectCluster[];
  risks: GeneratedRisk[];
};
