import { DEFAULT_TICK_RATE_HZ, type PongMessage } from '@headball/shared';

/**
 * Estimates the authoritative server tick on the client using RTT-compensated
 * pong samples and monotonic wall-clock advancement, independent of render FPS.
 */
export class ClockSync {
  private tickDtMs = 1000 / DEFAULT_TICK_RATE_HZ;
  private rttMs = 0;
  private jitterMs = 0;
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
    this.jitterMs = 0;
    this.anchorTick = 0;
    this.anchorPerfMs = 0;
    this.hasAnchor = false;
  }

  onPong(pong: PongMessage, nowPerfMs: number): number {
    const sampleRtt = Math.max(0, Math.round(nowPerfMs - pong.clientTime));
    const prevRtt = this.rttMs;
    if (this.rttMs === 0) {
      this.rttMs = sampleRtt;
      this.jitterMs = 0;
    } else {
      const diff = Math.abs(sampleRtt - this.rttMs);
      const rttAlpha = diff > 40 ? 0.5 : 0.3;
      this.jitterMs = this.jitterMs * 0.78 + Math.min(200, diff) * 0.22;
      this.rttMs = Math.round(this.rttMs * (1 - rttAlpha) + sampleRtt * rttAlpha);
    }

    // One-way delay approximation (~RTT / 2) puts our estimate at the current server tick
    const oneWayTicks = (sampleRtt * 0.5) / this.tickDtMs;
    const targetAnchorTick = pong.serverTick + oneWayTicks;

    if (!this.hasAnchor) {
      this.anchorTick = targetAnchorTick;
      this.anchorPerfMs = nowPerfMs;
      this.hasAnchor = true;
    } else {
      const predictedNow = this.estimateTickFloat(nowPerfMs);
      const drift = targetAnchorTick - predictedNow;
      if (Math.abs(drift) > 8) {
        this.anchorTick = targetAnchorTick;
        this.anchorPerfMs = nowPerfMs;
      } else {
        // Blend faster when RTT shifts sharply or sample is clean, preventing laggy clock adaptation
        const rttStep = Math.abs(sampleRtt - prevRtt);
        const alpha = rttStep > 40 ? 0.45 : sampleRtt <= this.rttMs + 5 ? 0.35 : 0.15;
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
   * Estimates the server tick at which an input packet sent at `nowPerfMs` will arrive.
   */
  estimateArrivalTick(nowPerfMs: number): number | undefined {
    if (!this.hasAnchor) return undefined;
    const oneWayTicks = (this.rttMs * 0.5) / this.tickDtMs;
    return Math.max(0, Math.round(this.estimateTickFloat(nowPerfMs) + oneWayTicks));
  }

  getRttMs(): number {
    return this.rttMs;
  }

  getJitterMs(): number {
    return Math.round(this.jitterMs);
  }

  private estimateTickFloat(nowPerfMs: number): number {
    const elapsedMs = Math.max(0, nowPerfMs - this.anchorPerfMs);
    return this.anchorTick + elapsedMs / this.tickDtMs;
  }
}
