import type { ServerEvent } from '@headball/shared';

/**
 * Procedural Web Audio API sound synthesizer.
 * Deduplicates server events by unique event.id so input replays or retries never double-play audio.
 */
export class SoundSynthesizer {
  private ctx: AudioContext | null = null;
  private muted = false;
  private readonly handledEventIds = new Set<number>();

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  isMuted(): boolean {
    return this.muted;
  }

  resetEventCache(): void {
    this.handledEventIds.clear();
  }

  markEventHandled(eventId: number): boolean {
    if (this.handledEventIds.has(eventId)) {
      return false;
    }
    this.handledEventIds.add(eventId);
    if (this.handledEventIds.size > 500) {
      const oldest = this.handledEventIds.values().next().value;
      if (oldest !== undefined) {
        this.handledEventIds.delete(oldest);
      }
    }
    return true;
  }

  private getContext(): AudioContext | null {
    if (this.muted || typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  handleServerEvent(event: ServerEvent): boolean {
    if (!this.markEventHandled(event.id)) {
      return false;
    }

    switch (event.type) {
      case 'BALL_KICKED':
        this.playKick();
        break;
      case 'PLAYER_JUMPED':
        this.playJump();
        break;
      case 'GOAL_SCORED':
        this.playGoal();
        break;
      case 'MATCH_STARTED':
      case 'MATCH_ENDED':
        this.playWhistle();
        break;
    }

    return true;
  }

  playKick(): void {
    const ctx = this.getContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(190, now);
    osc.frequency.exponentialRampToValueAtTime(55, now + 0.11);

    gain.gain.setValueAtTime(0.24, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.12);
  }

  playJump(): void {
    const ctx = this.getContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.exponentialRampToValueAtTime(440, now + 0.09);

    gain.gain.setValueAtTime(0.11, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.1);
  }

  playWhistle(): void {
    const ctx = this.getContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(2450, now);
    osc.frequency.setValueAtTime(2600, now + 0.08);
    osc.frequency.setValueAtTime(2400, now + 0.16);

    gain.gain.setValueAtTime(0.12, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.33);
  }

  playGoal(): void {
    const ctx = this.getContext();
    if (!ctx) return;

    const notes = [523.25, 659.25, 783.99, 1046.5];
    const base = ctx.currentTime;
    notes.forEach((freq, idx) => {
      const start = base + idx * 0.075;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.11, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.25);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.26);
    });

    // Stadium crowd roar swell behind the goal fanfare
    const durationSec = 1.15;
    const sampleCount = Math.floor(ctx.sampleRate * durationSec);
    const noiseBuffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) {
      data[i] = Math.random() * 2 - 1;
    }

    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(750, base);
    filter.frequency.linearRampToValueAtTime(1150, base + 0.4);
    filter.frequency.linearRampToValueAtTime(620, base + durationSec);
    filter.Q.value = 0.85;

    const crowdGain = ctx.createGain();
    crowdGain.gain.setValueAtTime(0.001, base);
    crowdGain.gain.linearRampToValueAtTime(0.14, base + 0.16);
    crowdGain.gain.exponentialRampToValueAtTime(0.001, base + durationSec);

    noise.connect(filter);
    filter.connect(crowdGain);
    crowdGain.connect(ctx.destination);
    noise.start(base);
    noise.stop(base + durationSec);
  }
}
