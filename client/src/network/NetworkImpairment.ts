export interface NetworkImpairmentConfig {
  enabled: boolean;
  latencyMs: number;
  jitterMs: number;
  dropSnapshotPct: number;
}

export const DEFAULT_IMPAIRMENT_CONFIG: NetworkImpairmentConfig = {
  enabled: false,
  latencyMs: 0,
  jitterMs: 0,
  dropSnapshotPct: 0,
};

/**
 * Development-only network impairment simulator for testing latency, jitter, and dropped snapshots.
 * In production builds this is a no-op pass-through.
 */
export class NetworkImpairmentSimulator {
  private config: NetworkImpairmentConfig = { ...DEFAULT_IMPAIRMENT_CONFIG };
  private readonly isDev: boolean;

  constructor(isDev: boolean = import.meta.env.DEV) {
    this.isDev = isDev;
  }

  getConfig(): NetworkImpairmentConfig {
    return { ...this.config };
  }

  setConfig(next: Partial<NetworkImpairmentConfig>): void {
    if (!this.isDev) return;
    this.config = {
      enabled: next.enabled ?? this.config.enabled,
      latencyMs: Math.max(0, Math.min(1000, next.latencyMs ?? this.config.latencyMs)),
      jitterMs: Math.max(0, Math.min(300, next.jitterMs ?? this.config.jitterMs)),
      dropSnapshotPct: Math.max(0, Math.min(80, next.dropSnapshotPct ?? this.config.dropSnapshotPct)),
    };
  }

  scheduleOutbound(fn: () => void): void {
    if (!this.isDev || !this.config.enabled) {
      fn();
      return;
    }
    const delay = this.computeDelayMs();
    if (delay <= 0) {
      fn();
    } else {
      window.setTimeout(fn, delay);
    }
  }

  scheduleInboundSnapshot(fn: () => void): void {
    if (!this.isDev || !this.config.enabled) {
      fn();
      return;
    }
    if (this.config.dropSnapshotPct > 0 && Math.random() * 100 < this.config.dropSnapshotPct) {
      return;
    }
    const delay = this.computeDelayMs();
    if (delay <= 0) {
      fn();
    } else {
      window.setTimeout(fn, delay);
    }
  }

  private computeDelayMs(): number {
    const jitter = this.config.jitterMs > 0 ? (Math.random() * 2 - 1) * this.config.jitterMs : 0;
    return Math.max(0, Math.round(this.config.latencyMs + jitter));
  }
}
