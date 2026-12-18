export type RiskErrorCode =
  | 'INVALID_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'ISSUE_NOT_FOUND'
  | 'UPSTREAM_UNAVAILABLE'
  | 'ANALYSIS_TIMEOUT'
  | 'INTERNAL_ERROR';

export class RiskAssessmentError extends Error {
  constructor(
    public readonly code: RiskErrorCode,
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export function remainingMilliseconds(deadline: number): number {
  const remaining = deadline - Date.now();
  if (remaining < 250) {
    throw new RiskAssessmentError(
      'ANALYSIS_TIMEOUT',
      504,
      'The risk assessment timed out.',
    );
  }
  return remaining;
}

export function timeoutSignal(deadline: number): AbortSignal {
  return AbortSignal.timeout(remainingMilliseconds(deadline));
}
