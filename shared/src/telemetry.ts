export type NetworkQualityProfile =
  | 'STABLE'
  | 'MODERATE_LATENCY'
  | 'HIGH_LATENCY'
  | 'UNSTABLE'
  | 'SEVERE';

export type KickOutcomeReason =
  | 'DIRECT_ACCEPTED'
  | 'REWIND_ACCEPTED'
  | 'OUT_OF_RANGE'
  | 'COOLDOWN'
  | 'POST_TOUCH_INVALIDATED'
  | 'OUT_OF_REWIND_WINDOW'
  | 'SEGMENT_BOUNDARY'
  | 'INACTIVE_PHASE';

export interface ServerSimTelemetry {
  tickDurationMs: number;
  loopLatenessMs: number;
  debtMs: number;
  stepsPerIteration: number;
  overloadCount: number;
  droppedTicks: number;
  inputAgeMs: number;
  inputQueueDepth: number;
  kickAccepted: number;
  kickRejected: number;
  kickPostTouchInvalidated: number;
}

export interface NetworkProfileInput {
  rttMs: number;
  jitterMs: number;
  packetLossPct?: number;
  underruns?: number;
}

export interface NetworkProfileAssessment {
  profile: NetworkQualityProfile;
  label: string;
  recommendedInterpFloorMs: number;
  conservativeExtrapCeilingMs: number;
}

/**
 * Classifies connection quality from RTT, jitter, packet loss / sequence gaps,
 * and interpolation buffer underruns rather than ping alone.
 */
export function classifyNetworkProfile(
  input: NetworkProfileInput
): NetworkProfileAssessment {
  const rtt = Math.max(0, input.rttMs);
  const jitter = Math.max(0, input.jitterMs);
  const loss = Math.max(0, input.packetLossPct ?? 0);
  const underruns = Math.max(0, input.underruns ?? 0);

  if (rtt >= 230 || loss >= 4 || jitter >= 45) {
    return {
      profile: 'SEVERE',
      label: 'Severe',
      recommendedInterpFloorMs: 140,
      conservativeExtrapCeilingMs: 110,
    };
  }

  if (jitter >= 22 || loss >= 1.5 || underruns >= 4) {
    return {
      profile: 'UNSTABLE',
      label: 'Unstable',
      recommendedInterpFloorMs: 115,
      conservativeExtrapCeilingMs: 120,
    };
  }

  if (rtt >= 145) {
    return {
      profile: 'HIGH_LATENCY',
      label: 'High Latency',
      recommendedInterpFloorMs: 100,
      conservativeExtrapCeilingMs: 135,
    };
  }

  if (rtt >= 75 || jitter >= 10) {
    return {
      profile: 'MODERATE_LATENCY',
      label: 'Moderate Latency',
      recommendedInterpFloorMs: 75,
      conservativeExtrapCeilingMs: 150,
    };
  }

  return {
    profile: 'STABLE',
    label: 'Stable',
    recommendedInterpFloorMs: 45,
    conservativeExtrapCeilingMs: 150,
  };
}
