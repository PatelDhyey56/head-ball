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
        <span>Transport</span>
        <strong>
          {metrics.transportMode === 'WEBRTC_UDP'
            ? 'UDP (WebRTC)'
            : metrics.transportMode === 'NATIVE_DGRAM_UDP'
              ? 'UDP (dgram)'
              : metrics.transportMode === 'LOCAL_PRACTICE'
                ? 'Offline Bot'
                : 'WS Fallback'}
        </strong>
        <span>Net Profile</span>
        <strong>{metrics.networkProfileLabel}</strong>
        <span>Server Tick / Snap</span>
        <strong>
          {metrics.tickRateHz} / {metrics.snapshotRateHz} Hz
        </strong>
        <span>RTT / Min / Jitter</span>
        <strong>
          {metrics.rttMs} / {metrics.minRttMs} / {metrics.jitterMs} ms
        </strong>
        <span>Clock Offset</span>
        <strong>
          {metrics.clockOffsetMs} ms ({Math.round(metrics.offsetConfidence * 100)}%)
        </strong>
        <span>Interp / Age</span>
        <strong>
          {metrics.interpDelayMs} / {metrics.snapshotAgeMs} ms
        </strong>
        <span>Underruns / Gaps</span>
        <strong>
          {metrics.underrunCount} / {metrics.missingIntervals}
        </strong>
        <span>Reconcile / Ball Err</span>
        <strong>
          {metrics.reconciliationError.toFixed(2)} / {metrics.ballCorrectionDistance.toFixed(2)} m
        </strong>
        <span>Replay / Pending</span>
        <strong>
          {metrics.replayDepth} / {metrics.pendingInputs}
        </strong>
        <span>Srv Tick / Lat / Debt</span>
        <strong>
          {metrics.tickDurationMs.toFixed(1)} / {metrics.loopLatenessMs.toFixed(1)} / {metrics.simDebtMs.toFixed(0)} ms
        </strong>
        <span>Overload / Dropped</span>
        <strong>
          {metrics.overloadCount} / {metrics.droppedTicks}
        </strong>
        <span>Kicks Ok / Rej / Touch</span>
        <strong>
          {metrics.kickAccepted} / {metrics.kickRejected} / {metrics.kickPostTouchInvalidated}
        </strong>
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
