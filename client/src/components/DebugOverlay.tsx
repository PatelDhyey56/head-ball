import type { DebugMetrics } from '../game/HeadBallScene.js';
import type { NetworkImpairmentConfig } from '../network/NetworkImpairment.js';

interface DebugOverlayProps {
  metrics: DebugMetrics;
  impairment: NetworkImpairmentConfig;
  onUpdateImpairment: (next: Partial<NetworkImpairmentConfig>) => void;
}

export function DebugOverlay({
  metrics,
  impairment,
  onUpdateImpairment,
}: DebugOverlayProps) {
  const isDev = import.meta.env.DEV;

  return (
    <div className="debug-overlay" data-testid="debug-overlay">
      <div className="debug-title">NET / SYNC DEBUG</div>
      <div className="debug-grid">
        <span>FPS</span>
        <strong>{metrics.fps}</strong>
        <span>RTT</span>
        <strong>{metrics.rttMs} ms</strong>
        <span>Server Tick</span>
        <strong>{metrics.serverTick}</strong>
        <span>Snapshot Age</span>
        <strong>{metrics.snapshotAgeMs} ms</strong>
        <span>Reconcile Err</span>
        <strong>{metrics.reconciliationError.toFixed(3)} m</strong>
        <span>Tick Duration</span>
        <strong>{metrics.tickDurationMs.toFixed(2)} ms</strong>
        <span>Dropped Ticks</span>
        <strong>{metrics.droppedTicks}</strong>
        <span>Pending Inputs</span>
        <strong>{metrics.pendingInputs}</strong>
      </div>

      {isDev && (
        <div className="impairment-panel">
          <label className="impairment-toggle">
            <input
              type="checkbox"
              checked={impairment.enabled}
              onChange={(e) => onUpdateImpairment({ enabled: e.target.checked })}
            />
            <span>Dev Net Impairment</span>
          </label>
          <div className="impairment-slider">
            <label>Latency: {impairment.latencyMs}ms</label>
            <input
              type="range"
              min={0}
              max={400}
              step={10}
              value={impairment.latencyMs}
              onChange={(e) => onUpdateImpairment({ latencyMs: Number(e.target.value) })}
              disabled={!impairment.enabled}
            />
          </div>
          <div className="impairment-slider">
            <label>Jitter: {impairment.jitterMs}ms</label>
            <input
              type="range"
              min={0}
              max={150}
              step={5}
              value={impairment.jitterMs}
              onChange={(e) => onUpdateImpairment({ jitterMs: Number(e.target.value) })}
              disabled={!impairment.enabled}
            />
          </div>
          <div className="impairment-slider">
            <label>Drop Snaps: {impairment.dropSnapshotPct}%</label>
            <input
              type="range"
              min={0}
              max={50}
              step={5}
              value={impairment.dropSnapshotPct}
              onChange={(e) => onUpdateImpairment({ dropSnapshotPct: Number(e.target.value) })}
              disabled={!impairment.enabled}
            />
          </div>
        </div>
      )}
    </div>
  );
}
