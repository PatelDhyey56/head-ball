import { DEFAULT_TICK_RATE_HZ, type PongMessage } from '@headball/shared';

const MAX_CLOCK_SAMPLES = 12;

/**
 * Estimates authoritative server tick and monotonic clock offset using
 * NTP-style 4-timestamp exchanges (T1 client send, T2 server recv,
 * T3 server send, T4 client recv) with outlier filtering.
 */
export class ClockSync {
  private tickDtMs = 1000 / DEFAULT_TICK_RATE_HZ;
  private rttMs = 0;
  private minRttMs = 0;
  private jitterMs = 0;
  private rttVarianceMs = 0;
  private clockOffsetMs = 0;
  private offsetConfidence = 0;
  private rttSamples: number[] = [];
  private anchorTick = 0;
  private anchorPerfMs = 0;
  private hasAnchor = false;

  setTickRateHz(tickRateHz: number): void {
    if (Number.isFinite(tickRateHz) && tickRateHz > 0) {
      this.tickDtMs = 1000 / tickRateHz;
    }
  }

  reset(): void {
    this.rttMs = 0;
    this.minRttMs = 0;
    this.jitterMs = 0;
    this.rttVarianceMs = 0;
    this.clockOffsetMs = 0;
    this.offsetConfidence = 0;
    this.rttSamples = [];
    this.anchorTick = 0;
    this.anchorPerfMs = 0;
    this.hasAnchor = false;
  }

  onPong(pong: PongMessage, nowPerfMs: number): number {
    const t1 = pong.clientTime;
    const t2 = pong.serverReceiveTime ?? pong.serverTime;
    const t3 = pong.serverTime;
    const t4 = nowPerfMs;

    const serverProcMs = Math.max(0, t3 - t2);
    const sampleRtt = Math.max(0, Math.round(t4 - t1 - serverProcMs));
    const sampleOffset = (t2 - t1 + (t3 - t4)) * 0.5;
    const prevRtt = this.rttMs;

    this.rttSamples.push(sampleRtt);
    if (this.rttSamples.length > MAX_CLOCK_SAMPLES) {
      this.rttSamples.shift();
    }

    let windowMin = this.rttSamples[0];
    let sum = 0;
    for (const s of this.rttSamples) {
      if (s < windowMin) windowMin = s;
      sum += s;
    }
    const mean = sum / this.rttSamples.length;
    let sqDiffSum = 0;
    for (const s of this.rttSamples) {
      const d = s - mean;
      sqDiffSum += d * d;
    }
    const sustainedShift =
      this.rttSamples.length >= 3 &&
      Math.min(...this.rttSamples.slice(-3)) > this.minRttMs + 45;
    if (sustainedShift) {
      this.rttSamples = this.rttSamples.slice(-3);
      windowMin = Math.min(...this.rttSamples);
    }
    this.minRttMs = windowMin;
    this.rttVarianceMs = Math.round(Math.sqrt(sqDiffSum / this.rttSamples.length));

    const isOutlier =
      !sustainedShift &&
      this.rttSamples.length >= 4 &&
      sampleRtt > this.minRttMs * 1.75 + 50;

    if (this.rttMs === 0) {
      this.rttMs = sampleRtt;
      this.jitterMs = 0;
      this.clockOffsetMs = sampleOffset;
    } else {
      const diff = Math.abs(sampleRtt - this.rttMs);
      const rttAlpha = isOutlier ? 0.12 : diff > 40 ? 0.5 : 0.3;
      this.jitterMs = this.jitterMs * 0.78 + Math.min(200, diff) * 0.22;
      this.rttMs = Math.round(this.rttMs * (1 - rttAlpha) + sampleRtt * rttAlpha);

      const offsetAlpha = isOutlier ? 0.08 : 0.25;
      this.clockOffsetMs =
        this.clockOffsetMs * (1 - offsetAlpha) + sampleOffset * offsetAlpha;
    }

    const sampleFactor = Math.min(1, this.rttSamples.length / 6);
    const stabilityFactor = 1 / (1 + this.jitterMs / 40);
    this.offsetConfidence = Number((sampleFactor * stabilityFactor).toFixed(2));

    // One-way delay approximation puts our estimate at the current server tick
    const effectiveRtt = isOutlier ? this.rttMs : sampleRtt;
    const oneWayTicks = (effectiveRtt * 0.5) / this.tickDtMs;
    const targetAnchorTick = pong.serverTick + oneWayTicks;

    if (!this.hasAnchor) {
      this.anchorTick = targetAnchorTick;
      this.anchorPerfMs = nowPerfMs;
      this.hasAnchor = true;
    } else {
      const predictedNow = this.estimateTickFloat(nowPerfMs);
      const drift = targetAnchorTick - predictedNow;
      if (!isOutlier && Math.abs(drift) > 8) {
        this.anchorTick = targetAnchorTick;
        this.anchorPerfMs = nowPerfMs;
      } else {
        const rttStep = Math.abs(sampleRtt - prevRtt);
        const alpha = isOutlier
          ? 0.08
          : rttStep > 40
            ? 0.45
            : sampleRtt <= this.rttMs + 5
              ? 0.35
              : 0.15;
        this.anchorTick = predictedNow + drift * alpha;
        this.anchorPerfMs = nowPerfMs;
      }
    }

    return sampleRtt;
  }

  onSnapshotTick(serverTick: number, nowPerfMs: number): void {
    const oneWayTicks = (this.rttMs * 0.5) / this.tickDtMs;
    const estimatedNowTick = serverTick + oneWayTicks;

    if (!this.hasAnchor) {
      this.anchorTick = estimatedNowTick;
      this.anchorPerfMs = nowPerfMs;
      this.hasAnchor = true;
      return;
    }

    const predictedNow = this.estimateTickFloat(nowPerfMs);
    const drift = estimatedNowTick - predictedNow;
    if (Math.abs(drift) > 10) {
      this.anchorTick = estimatedNowTick;
      this.anchorPerfMs = nowPerfMs;
    } else if (Math.abs(drift) > 1.5) {
      this.anchorTick = predictedNow + drift * 0.15;
      this.anchorPerfMs = nowPerfMs;
    }
  }

  estimateServerTick(nowPerfMs: number): number | undefined {
    if (!this.hasAnchor) return undefined;
    return Math.max(0, Math.round(this.estimateTickFloat(nowPerfMs)));
  }

  /**
   * Estimates the server tick at which a packet sent at `nowPerfMs` will arrive.
   */
  estimateArrivalTick(nowPerfMs: number): number | undefined {
    if (!this.hasAnchor) return undefined;
    const oneWayTicks = (this.rttMs * 0.5) / this.tickDtMs;
    return Math.max(0, Math.round(this.estimateTickFloat(nowPerfMs) + oneWayTicks));
  }

  getRttMs(): number {
    return this.rttMs;
  }

  getMinRttMs(): number {
    return this.minRttMs;
  }

  getJitterMs(): number {
    return Math.round(this.jitterMs);
  }

  getRttVarianceMs(): number {
    return this.rttVarianceMs;
  }

  getClockOffsetMs(): number {
    return Math.round(this.clockOffsetMs);
  }

  getOffsetConfidence(): number {
    return this.offsetConfidence;
  }

  private estimateTickFloat(nowPerfMs: number): number {
    const elapsedMs = Math.max(0, nowPerfMs - this.anchorPerfMs);
    return this.anchorTick + elapsedMs / this.tickDtMs;
  }
}
