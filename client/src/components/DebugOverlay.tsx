import type { DebugMetrics } from '../game/HeadBallScene.js';
import type { NetworkImpairmentConfig } from '../network/NetworkImpairment.js';
import type { ClientRuntimeConfig } from './HomeScreen.js';

interface DebugOverlayProps {
  metrics: DebugMetrics;
  clientConfig: ClientRuntimeConfig;
  impairment: NetworkImpairmentConfig;
  onUpdateClientConfig: (patch: Partial<ClientRuntimeConfig>) => void;
  onUpdateSnapshotRate: (snapshotRateHz: number) => void;
  onUpdateImpairment: (next: Partial<NetworkImpairmentConfig>) => void;
}

export function DebugOverlay({
  metrics,
  clientConfig,
  impairment,
  onUpdateClientConfig,
  onUpdateSnapshotRate,
  onUpdateImpairment,
}: DebugOverlayProps) {
  const isDev = import.meta.env.DEV;
  const snapshotChoices = [15, 20, 30, 60].filter((rate) => rate <= metrics.tickRateHz);

  return (
    <div className="debug-overlay" data-testid="debug-overlay">
      <div className="debug-title">NET / TICK / FPS DEBUG</div>
      <div className="debug-grid">
        <span>FPS</span>
        <strong>
          {metrics.fps} {clientConfig.targetFps ? `(cap ${clientConfig.targetFps})` : '(Auto)'}
        </strong>
        <span>Server Tick Rate</span>
        <strong>{metrics.tickRateHz} Hz</strong>
        <span>Snapshot Rate</span>
        <strong>{metrics.snapshotRateHz} Hz</strong>
        <span>RTT / Jitter</span>
        <strong>
          {metrics.rttMs} / {metrics.jitterMs} ms
        </strong>
        <span>Interp Buffer</span>
        <strong>{metrics.interpDelayMs} ms</strong>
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

      <div className="impairment-panel">
        <div className="debug-title">RUNTIME TUNING</div>
        <label className="config-field">
          <span>Target Client FPS</span>
          <select
            value={clientConfig.targetFps ?? 'auto'}
            onChange={(e) => {
              onUpdateClientConfig({
                targetFps: e.target.value === 'auto' ? null : Number(e.target.value),
              });
              e.currentTarget.blur();
            }}
          >
            <option value="auto">Auto (Display)</option>
            <option value={60}>60 FPS</option>
            <option value={30}>30 FPS</option>
            <option value={15}>15 FPS</option>
          </select>
        </label>

        <label className="config-field">
          <span>Snapshot Rate (Server)</span>
          <select
            value={metrics.snapshotRateHz}
            onChange={(e) => {
              onUpdateSnapshotRate(Number(e.target.value));
              e.currentTarget.blur();
            }}
          >
            {snapshotChoices.map((rate) => (
              <option key={rate} value={rate}>
                {rate} Hz
              </option>
            ))}
          </select>
        </label>

        <div className="impairment-slider">
          <label>Base Interp Delay: {clientConfig.interpDelayMs}ms</label>
          <input
            type="range"
            min={15}
            max={150}
            step={5}
            value={clientConfig.interpDelayMs}
            onChange={(e) => onUpdateClientConfig({ interpDelayMs: Number(e.target.value) })}
          />
        </div>
      </div>

      {isDev && (
        <div className="impairment-panel">
          <label className="impairment-toggle">
            <input
              type="checkbox"
              checked={impairment.enabled}
              onChange={(e) => {
                onUpdateImpairment({ enabled: e.target.checked });
                e.currentTarget.blur();
              }}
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
